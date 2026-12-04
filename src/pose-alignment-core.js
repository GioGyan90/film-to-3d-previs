import { MathUtils, PerspectiveCamera, Plane, Raycaster, Vector2, Vector3 } from 'three';
import { readAlignmentState, reverseBends, wristWarnings } from './joint-alignment.js';
import { inspectMeshes, measureMeshContact } from './mesh-check.js';
import { JOINTS, clampJoint, minimumFootHeight, probeScene, torsoPoint } from './rig.js';
import { ACTION_INTERACTION_REGIONS, ACTION_INTERACTION_TOLERANCE, evaluateActionDefinition, measureActionInteraction,
  measureActionMetrics, metricComparisons } from './pose-action-definition.js';

const SIDES = ['L', 'R'];
const JOINT_LIMITS = new Map(JOINTS.map(joint => [joint.id, joint.limits]));
const ACTION_POINTS = ['chest','pelvis','hipL','hipR','ankleL','ankleR'];
const ACTION_SUPPORT = { left:['L'], right:['R'], both:SIDES, airborne:[] };
const FACING_REGIONS = { front:[[0,26]], back:[[154,180]], side:[[74,106]], oblique:[[34,66],[114,146]] };
const INTERACTION_REGIONS = Object.fromEntries(Object.entries(ACTION_INTERACTION_REGIONS).map(([key,[min,max]])=>
  [key,[[min===0?min:min+3,max===180?max:max-3]]]));
const TILT_REGIONS = { left:[[-88,-10]], right:[[10,88]], upright:[[-6,6]] };
const MAX_PROJECTED_ACTION_ERROR = .02;
const REFINE_PROJECTION_ERROR = .008;
const ACTION_WEIGHTS = [.035,.090];
const AMPLITUDE_METRICS = new Set(['legSpread2DDeg','supportTorso2DDeg','primaryBend2DDeg','legSpreadDeg','supportTorsoDeg']);

export const ALIGN_GROUPS = [
  { id: 'all', label: '全身' }, { id: 'torso', label: '头与躯干' },
  { id: 'arms', label: '双臂' }, { id: 'armL', label: '左臂与手' }, { id: 'armR', label: '右臂与手' },
  { id: 'legs', label: '双腿' }, { id: 'legL', label: '左腿与脚' }, { id: 'legR', label: '右腿与脚' },
];

const ARM = [
  ['shoulder', '肩', 'upperArm'], ['elbow', '肘', 'forearm'], ['wrist', '腕', 'hand'],
  ['indexBase', '食指根'], ['littleBase', '小指根'], ['fingertip', '中指尖'],
];
const LEG = [
  ['hip', '髋', 'thigh'], ['knee', '膝', 'shin'], ['ankle', '踝', 'foot'],
  ['heel', '脚跟'], ['toe', '脚尖'],
];
const TORSO = [['head', '头部中心'], ['chest', '胸廓中心'], ['abdomen', '腰腹中心'], ['pelvis', '骨盆中心']];
const MESH_PARTS = [
  ...TORSO.map(([id]) => id),
  ...SIDES.flatMap(side => [...ARM,...LEG].flatMap(([, , bone]) => bone ? [bone+side] : [])),
];

export const ALIGN_POINTS = [
  ...TORSO.map(([id, label]) => ({ id, label, group: 'torso' })),
  ...SIDES.flatMap(side => [
    ...ARM.map(([name, label]) => ({ id: name+side, label: (side === 'L' ? '左' : '右')+label, side, group: 'arm'+side })),
    ...LEG.map(([name, label]) => ({ id: name+side, label: (side === 'L' ? '左' : '右')+label, side, group: 'leg'+side })),
  ]),
];

const HAND = ['indexBase', 'littleBase', 'fingertip'];
const GROUPS = {
  all: ['torso', 'armL', 'armR', 'legL', 'legR'], torso: ['torso'],
  arms: ['armL', 'armR'], armL: ['armL'], armR: ['armR'],
  legs: ['legL', 'legR'], legL: ['legL'], legR: ['legR'],
};
const REQUIRED = {
  torso: ['head','chest','pelvis'],
  ...Object.fromEntries(SIDES.flatMap(side => [
    ['arm'+side, ['shoulder', 'elbow', 'wrist'].map(name => name+side)],
    ['leg'+side, ['hip', 'knee', 'ankle'].map(name => name+side)],
  ])),
};

const isConfirmed = mark => mark?.state === 'confirmed'
  && [mark.x, mark.y].every(value => Number.isFinite(value) && value >= 0 && value <= 1);
const readyHand = (marks, side) => HAND.every(name => isConfirmed(marks[name+side]));
const fitPoints = (marks, groups, fitAbdomen = false) => ALIGN_POINTS.filter(({id,group,side}) =>
  groups.includes(group) && isConfirmed(marks[id]) && (id !== 'abdomen' || fitAbdomen) &&
  (!HAND.some(name=>name+side===id) || readyHand(marks,side))).map(point=>({...point,mark:marks[point.id]}));

function cameraFor(shot, aspect) {
  if (shot?.isCamera) {
    const camera = shot.clone();
    shot.updateWorldMatrix(true, false);
    shot.matrixWorld.decompose(camera.position, camera.quaternion, camera.scale);
    if (camera.isPerspectiveCamera && Number.isFinite(aspect) && aspect > 0) camera.aspect = aspect;
    camera.updateProjectionMatrix();
    camera.updateMatrixWorld(true);
    return camera;
  }
  const camera = new PerspectiveCamera(shot.fov, aspect, .035, 90);
  camera.position.fromArray(shot.position);
  camera.lookAt(...shot.target);
  camera.updateMatrixWorld(true);
  return camera;
}

const handAdapters = new WeakMap();

function handModel(rig, side) {
  let cached = handAdapters.get(rig);
  if (!cached) handAdapters.set(rig, cached = {});
  if (cached[side]) return cached[side];
  const name = key => rig.model.getObjectByName(key+side);
  const tip = name('middle03');
  const before = name('middle02');
  const mesh = rig.surfaceMesh('hand'+side);
  const tipLocal = new Vector3();
  if (tip && before) {
    const tipWorld = tip.getWorldPosition(new Vector3());
    const axis = tipWorld.clone().sub(before.getWorldPosition(new Vector3())).normalize();
    const bones = mesh?.skeleton?.bones;
    const tipIndex = bones?.indexOf(tip) ?? -1;
    const skin = mesh?.geometry.getAttribute('skinIndex');
    const weights = mesh?.geometry.getAttribute('skinWeight');
    let extreme = 0;
    if (tipIndex >= 0 && skin && weights) {
      const vertex = new Vector3();
      for (let i = 0; i < skin.count; i++) {
        const influence = [0, 1, 2, 3].reduce((sum, component) =>
          sum+(skin.getComponent(i, component) === tipIndex ? weights.getComponent(i, component) : 0), 0);
        if (influence < .85) continue;
        mesh.localToWorld(mesh.getVertexPosition(i, vertex));
        const distance = vertex.clone().sub(tipWorld).dot(axis);
        if (distance <= extreme) continue;
        extreme = distance;
        tipLocal.copy(tip.worldToLocal(vertex));
      }
    }
    if (!extreme) {
      const segmentLength = tipWorld.distanceTo(before.getWorldPosition(new Vector3()));
      tipLocal.copy(tip.worldToLocal(tipWorld.addScaledVector(axis, segmentLength)));
    }
  }
  return cached[side] = { index: name('index01'), little: name('little01'), tip, tipLocal };
}

function worldPoints(rig, ids) {
  const points = {};
  const requested = new Set(ids);
  const bonePoint = node => node?.getWorldPosition(new Vector3());
  for (const [id] of TORSO) {
    if (!requested.has(id)) continue;
    points[id] = torsoPoint(rig,id);
  }
  for (const side of SIDES) {
    for (const [name,, bone] of [...ARM, ...LEG]) {
      if (bone && requested.has(name+side)) points[name+side] = rig.point(bone+side);
    }
    if (HAND.some(name => requested.has(name+side))) {
      const hand = handModel(rig, side);
      points['indexBase'+side] = bonePoint(hand.index);
      points['littleBase'+side] = bonePoint(hand.little);
      points['fingertip'+side] = hand.tip?.localToWorld(hand.tipLocal.clone());
    }
    if (requested.has('heel'+side) || requested.has('toe'+side)) {
      [points['heel'+side], points['toe'+side]] = rig.supportPoints('foot'+side);
    }
  }
  return points;
}

function projectPoints(rig, camera, ids) {
  const points = {};
  for (const [id, world] of Object.entries(worldPoints(rig, ids))) {
    const p = world?.project(camera);
    if (!p || ![p.x, p.y, p.z].every(Number.isFinite) || Math.abs(p.z) > 1) {
      points[id] = null;
      continue;
    }
    points[id] = { x: (p.x+1)/2, y: (1-p.y)/2, visible: Math.abs(p.x) <= 1 && Math.abs(p.y) <= 1 };
  }
  return points;
}

const vector2 = (a, b, aspect) => [(b.x-a.x)*aspect, b.y-a.y];
const length = ([x, y]) => Math.hypot(x, y);
const cross = (a, b) => a[0]*b[1]-a[1]*b[0];
const dot = (a, b) => a[0]*b[0]+a[1]*b[1];
const turn = (a, b) => MathUtils.radToDeg(Math.atan2(cross(a,b), dot(a,b)));

function chainDirections(points, side, aspect, labels = ['shoulder', 'elbow', 'wrist']) {
  const [upper, hinge, endpoint] = labels.map(name => points[name+side]);
  return [upper, hinge, endpoint].every(Boolean)
    ? [vector2(upper, hinge, aspect), vector2(hinge, endpoint, aspect)]
    : null;
}

function handDirections(points, side, aspect) {
  const [wrist, tip, index, little] = ['wrist', 'fingertip', 'indexBase', 'littleBase'].map(name => points[name+side]);
  if (![wrist, tip, index, little].every(Boolean)) return null;
  const along = vector2(wrist, tip, aspect);
  const across = vector2(little, index, aspect);
  const alongLength = length(along);
  if (alongLength < .01) return null;
  return { along, alongLength, signedWidth: cross(along, across)/alongLength };
}

function directionChecks(points, known, aspect) {
  const issues = [];
  if (known.pelvis && known.chest && points.pelvis && points.chest) {
    const target = vector2(known.pelvis, known.chest, aspect);
    const actual = vector2(points.pelvis, points.chest, aspect);
    if ([target, actual].every(axis => length(axis) > .016)) {
      const angle = Math.abs(turn(target, actual));
      if (angle > 12) issues.push({ type: 'torso-axis', group: 'torso', angle, message: '骨盆到胸廓的画面倾斜与标注有偏差' });
    }
  }
  for (const [prefix, label] of [['shoulder', '双肩'], ['hip', '双髋']]) {
    const [left, right] = [prefix+'L', prefix+'R'];
    if (![known[left], known[right], points[left], points[right]].every(Boolean)) continue;
    const expectedOrder = (known[right].x - known[left].x)*aspect;
    const posedOrder = (points[right].x - points[left].x)*aspect;
    if (Math.min(Math.abs(expectedOrder), Math.abs(posedOrder)) > .016 && expectedOrder*posedOrder < 0) {
      issues.push({ type: 'anatomical-side-order', group: prefix === 'shoulder' ? 'torso' : 'legs',
        message: label+'的解剖左右在画面中的排序与标注相反' });
    }
  }
  for (const side of SIDES) {
    const group = 'arm'+side;
    const label = side === 'L' ? '左' : '右';
    const leg = 'leg'+side;
    if (REQUIRED[leg].every(id => known[id]) && !['heel','toe'].every(name => known[name+side])) {
      issues.push({ type:'leg-depth-evidence', group:leg,
        message:label+'腿的前后深度与屈膝幅度仍需核对，可补标脚跟和脚尖' });
    }
    const target = chainDirections(known, side, aspect);
    const actual = chainDirections(points, side, aspect);
    if (target && actual && [...target, ...actual].every(axis => length(axis) > .016)) {
      const expectedTurn = turn(...target);
      const actualTurn = turn(...actual);
      if (Math.abs(expectedTurn) > 15 && Math.abs(actualTurn) > 15 && expectedTurn*actualTurn < 0
        && Math.abs(expectedTurn-actualTurn) < 300) {
        issues.push({ type: 'elbow-direction', group, expectedTurn, actualTurn, message: label+'肘的画面折向与标注相反' });
      }
      const directions = [Math.abs(turn(target[0], actual[0])), Math.abs(turn(target[1], actual[1]))];
      directions.forEach((angle, index) => {
        if (angle > 20) issues.push({ type: index ? 'forearm-direction' : 'upper-arm-direction', group, angle,
          message: label+(index ? '前臂' : '大臂')+'的画面方向有偏差' });
      });
    }
    const sourceHand = handDirections(known, side, aspect);
    const modelHand = handDirections(points, side, aspect);
    const legIds = ['hip','knee','ankle'];
    const legTarget = chainDirections(known,side,aspect,legIds);
    const legModel = chainDirections(points,side,aspect,legIds);
    if (legTarget && legModel && [...legTarget,...legModel].every(axis=>length(axis)>.016)) {
      const expected = turn(...legTarget);
      const posed = turn(...legModel);
      if (Math.abs(expected)>15 && Math.abs(posed)>15 && expected*posed<0 && Math.abs(expected-posed)<300) {
        issues.push({type:'knee-direction',group:'leg'+side,expectedTurn:expected,actualTurn:posed,message:label+'膝的画面折向与标注相反'});
      }
    }
    const [targetHeel,targetToe,modelHeel,modelToe] = [known['heel'+side],known['toe'+side],points['heel'+side],points['toe'+side]];
    if (targetHeel && targetToe && modelHeel && modelToe) {
      const targetAxis = vector2(targetHeel,targetToe,aspect);
      const modelAxis = vector2(modelHeel,modelToe,aspect);
      if ([targetAxis,modelAxis].every(axis=>length(axis)>.015)) {
        const angle = Math.abs(turn(targetAxis,modelAxis));
        if (angle>25) issues.push({type:'foot-direction',group:'leg'+side,angle,message:label+'脚的跟到尖方向有偏差'});
      }
    }
    if ((known['wrist'+side] || HAND.some(name => known[name+side])) && !sourceHand) {
      issues.push({ type: 'hand-coverage', group, message: label+'手需要确认腕、食指根、小指根和中指尖' });
    }
    if (!sourceHand || !modelHand) continue;
    const { signedWidth, alongLength } = sourceHand;
    const modelWidth = modelHand.signedWidth;
    const angle = Math.abs(turn(sourceHand.along, modelHand.along));
    if (Math.abs(signedWidth) > .012 && signedWidth*modelWidth < 0) {
      issues.push({ type: 'hand-roll', group, signedWidth, modelWidth, message: label+'手的拇指侧与小指侧顺序相反' });
    }
    if (Math.abs(signedWidth) > .012 && Math.abs(modelWidth) < .68*Math.abs(signedWidth)) {
      issues.push({ type: 'hand-width', group, signedWidth, modelWidth, message: label+'手在镜头中偏侧立，掌面投影偏窄' });
    }
    if (angle > 20 || modelHand.alongLength < .73*alongLength) {
      issues.push({ type: 'hand-direction', group, angle, actualLength: modelHand.alongLength, expectedLength: alongLength,
        message: label+'腕到指尖的方向或画面长度有偏差' });
    }
  }
  return issues;
}

function abdomenEvidence(modelPoint, marks, aspect) {
  if (!isConfirmed(marks.abdomen)) return { ready:false };
  if (!modelPoint?.visible || !JOINT_LIMITS.has('abdomen')) {
    return { ready:false, reason:'白模缺少画面内可用于拟合的独立腰腹点' };
  }
  if (!REQUIRED.torso.every(id => isConfirmed(marks[id]))) {
    return { ready:false, reason:'独立腰腹拟合需要同时确认头部、胸廓和骨盆中心' };
  }
  const enoughSpan = ['pelvis','chest'].every(id => length(vector2(marks[id],marks.abdomen,aspect)) >= .012);
  return enoughSpan ? { ready:true } : { ready:false, reason:'腰腹与相邻躯干点的投影间隔过小，独立弯曲待复核' };
}

function snapshot(rig, camera, aspect, marks) {
  const points = projectPoints(rig, camera, ALIGN_POINTS.map(({id}) => id));
  const known = Object.fromEntries(ALIGN_POINTS.filter(({id}) => isConfirmed(marks[id])).map(({id}) => [id, marks[id]]));
  const deviations = ALIGN_POINTS.flatMap(({ id, group }) => {
    const mark = known[id], point = points[id];
    if (!mark || !point) return [];
    const dx = point.x-mark.x, dy = point.y-mark.y;
    return [{ id, group, dx, dy, distance: Math.hypot(dx,dy), point, mark }];
  });
  const coverage = Object.fromEntries(ALIGN_GROUPS.map(({id}) => {
    const groups = GROUPS[id];
    const required = groups.flatMap(group => REQUIRED[group]);
    const missing = required.filter(key => !known[key] || !points[key]);
    const confirmedIds = ALIGN_POINTS.filter(point => groups.includes(point.group) && known[point.id]).map(point => point.id);
    return [id, { ready: !missing.length, confirmed: confirmedIds.length, confirmedIds, required, missing }];
  }));
  coverage.all.readyGroups = GROUPS.all.filter(id => coverage[id].ready);
  coverage.all.ready = coverage.all.readyGroups.length > 0;
  const abdomen = abdomenEvidence(points.abdomen,marks,aspect);
  coverage.torso.abdomen = abdomen;
  const issues = directionChecks(points, known, aspect);
  if (abdomen.reason) issues.push({type:'abdomen-evidence',group:'torso',message:abdomen.reason});
  for (const { id, label } of ALIGN_GROUPS) {
    const { missing } = coverage[id];
    if (missing.length) issues.push({ type: 'coverage', group: id, missing, message: label+'缺少可用于拟合的确认点' });
  }
  return { points, deviations, coverage, issues };
}

export function alignmentSnapshot(rig, pose, shotCamera, aspect, marks = {}) {
  const previous = rig.pose;
  const camera = cameraFor(shotCamera, aspect);
  try {
    rig.apply(pose);
    rig.root.updateMatrixWorld(true);
    return snapshot(rig, camera, aspect, marks);
  } finally {
    rig.apply(previous);
  }
}

export function reviewActionDefinition(rig, pose, shotCamera, aspect, definition, { marks,group='all',groups,actors=[] } = {}) {
  if (!definition?.locked || definition.enabled === false) return null;
  const previous = rig.pose;
  const camera = cameraFor(shotCamera, aspect);
  const otherPelvis = interactionPelvis(rig,definition,actors);
  try {
    rig.apply(pose);
    const report = actionReview(definition,rig,camera,aspect,feetFloorHeights(rig),otherPelvis);
    if (!marks || !hasQuantitativeAction(definition)) return report;
    const requested = groups ?? GROUPS[group] ?? [];
    const ready = requested.filter(id=>REQUIRED[id]?.every(point=>isConfirmed(marks[point])));
    const allowPartial = !groups && group==='all';
    const fitGroups = allowPartial || ready.length===requested.length ? ready : [];
    const allowAbdomen = fitGroups.includes('torso') && isConfirmed(marks.abdomen) &&
      abdomenEvidence(projectPoints(rig,camera,['abdomen']).abdomen,marks,aspect).ready;
    const selected = fitPoints(marks,fitGroups,allowAbdomen);
    return reviewReprojection(report,selected,projectPoints(rig,camera,selected.map(({id})=>id)),aspect);
  } finally {
    rig.apply(previous);
  }
}

function actionPointIds(definition) {
  return [...new Set([...ACTION_POINTS,...(REQUIRED[definition.primary] ?? [])])];
}

function interactionPelvis(rig, definition, actors) {
  const role = definition?.interaction?.role;
  if (!role) return null;
  const peer = actors.find(actor=>actor!==rig && actor.role===role && actor.root.visible);
  const shape = peer?.configuredShape('pelvis');
  return shape ? new Vector3().lerpVectors(shape.a,shape.b,.5) : peer?.point('pelvis') ?? null;
}

const hasQuantitativeAction = definition => Boolean(Object.keys(definition.metrics ?? {}).length ||
  Number.isFinite(definition.interaction?.angleDeg));

function actionReview(definition, rig, camera, aspect, footFloorHeights, otherPelvis) {
  return evaluateActionDefinition(definition,{rig,camera,aspect,footFloorHeights,otherPelvis,
    points:projectPoints(rig,camera,actionPointIds(definition))});
}

function parametersFor(pose, groups, marks, allowRootYaw, allowAbdomen) {
  const parameters = [];
  const addJoint = (id, scale = 18) => {
    const angles = clampJoint(id, pose.joints?.[id]);
    for (const [axis, [min, max]] of JOINT_LIMITS.get(id).entries()) {
      parameters.push({ id, axis, value: angles[axis], min, max, scale });
    }
  };
  if (groups.includes('torso')) {
    addJoint('pelvis',allowAbdomen ? 14 : 18);
    if (allowAbdomen) addJoint('abdomen',30);
    for (const id of ['chest','neck','head']) addJoint(id);
  }
  if (allowRootYaw) {
    const yaw = pose.yaw ?? 0;
    parameters.push({ property:'yaw',value:yaw,min:yaw-125,max:yaw+125,scale:42 });
  }
  for (const side of SIDES) {
    if (groups.includes('arm'+side)) {
      addJoint('upperArm'+side);
      addJoint('forearm'+side);
      if (readyHand(marks, side)) {
        addJoint('hand'+side);
        parameters.push(
          { property: 'forearmRoll', side, value: pose.forearmRoll?.[side] ?? 0, min: -80, max: 80, scale: 26 },
          { property: 'fists', side, value: pose.fists?.[side] ?? 0, min: 0, max: 1, scale: .20 },
        );
      }
    }
    if (groups.includes('leg'+side)) for (const prefix of ['thigh', 'shin', 'foot']) addJoint(prefix+side);
  }
  return parameters;
}

function withParameters(base, parameters, values) {
  const pose = { ...base, joints: { ...base.joints } };
  for (let i = 0; i < parameters.length; i++) {
    const { id, axis, property, side } = parameters[i];
    if (id) {
      if (pose.joints[id] === base.joints?.[id]) pose.joints[id] = clampJoint(id, base.joints?.[id]);
      pose.joints[id][axis] = values[i];
    } else if (property === 'yaw') {
      pose.yaw = values[i];
    } else {
      if (pose[property] === base[property]) pose[property] = { ...base[property] };
      pose[property][side] = values[i];
    }
  }
  return pose;
}

const inner = (a, b) => a.reduce((sum, value, i) => sum+value*b[i], 0);
const cost = residual => inner(residual, residual);

function solveLinear(matrix, right) {
  const n = right.length;
  const rows = matrix.map((row, i) => [...row, right[i]]);
  for (let column = 0; column < n; column++) {
    let pivot = column;
    for (let row = column+1; row < n; row++) {
      if (Math.abs(rows[row][column]) > Math.abs(rows[pivot][column])) pivot = row;
    }
    [rows[column], rows[pivot]] = [rows[pivot], rows[column]];
    const divisor = rows[column][column];
    if (Math.abs(divisor) < 1e-12) return null;
    for (let j = column; j <= n; j++) rows[column][j] /= divisor;
    for (let i = 0; i < n; i++) {
      if (i === column) continue;
      const multiplier = rows[i][column];
      for (let j = column; j <= n; j++) rows[i][j] -= multiplier*rows[column][j];
    }
  }
  return rows.map(row => row[n]);
}

function refine(parameters, residual, seed) {
  let values = seed;
  let error = residual(values);
  let damping = .00008;
  const bounded = (value, { min, max }) => MathUtils.clamp(value, min, max);
  for (let iteration = 0; iteration < 16; iteration++) {
    const gradients = parameters.map((parameter, i) => {
      const trial = [...values];
      const step = parameter.scale*.035;
      trial[i] = bounded(values[i]+step, parameter);
      if (trial[i] === values[i]) trial[i] = bounded(values[i]-step, parameter);
      const actualStep = (trial[i]-values[i])/parameter.scale;
      return residual(trial).map((value, row) => (value-error[row])/actualStep);
    });
    const change = solveLinear(gradients.map((a, i) => gradients.map((b, j) =>
      inner(a,b)+(i === j ? damping : 0),
    )), gradients.map(column => -inner(column,error)));
    if (!change) break;
    const proposed = values.map((value, i) =>
      bounded(value+MathUtils.clamp(change[i],-1.2,1.2)*parameters[i].scale, parameters[i]));
    const next = residual(proposed);
    if (cost(next) < cost(error)-1e-10) {
      values = proposed;
      error = next;
      damping = Math.max(.000002, damping*.48);
    } else {
      damping *= 5;
    }
  }
  return values;
}

function pointAtDepth(camera, raycaster, normal, mark, anchor, offset = 0) {
  const position = anchor.clone().addScaledVector(normal, offset);
  const plane = new Plane().setFromNormalAndCoplanarPoint(normal, position);
  raycaster.setFromCamera(new Vector2(mark.x*2-1, 1-mark.y*2), camera);
  return raycaster.ray.intersectPlane(plane, new Vector3());
}

function pointsAtReach(camera, raycaster, mark, anchor, radius) {
  raycaster.setFromCamera(new Vector2(mark.x*2-1, 1-mark.y*2), camera);
  const { origin,direction } = raycaster.ray;
  const difference = anchor.clone().sub(origin);
  const closest = difference.dot(direction);
  const halfSquared = radius*radius-(difference.lengthSq()-closest*closest);
  if (halfSquared < -1e-8) return [];
  const half = Math.sqrt(Math.max(0,halfSquared));
  const roots = half < 1e-6 ? [closest] : [closest-half,closest+half];
  return roots.filter(distance => distance > .035)
    .map(distance => origin.clone().addScaledVector(direction,distance));
}

function coldStartSeeds(rig, pose, camera, groups, marks, screen, aspect, parameters, start) {
  const available = SIDES.flatMap(side => [
    { group:'arm'+side, joint:'hand'+side, base:'upperArm'+side, hinge:'forearm'+side,
      first:'shoulder'+side, middle:'elbow'+side, end:'wrist'+side },
    { group:'leg'+side, joint:'foot'+side, base:'thigh'+side, hinge:'shin'+side,
      first:'hip'+side, middle:'knee'+side, end:'ankle'+side },
  ]);
  const chains = available.filter(({ group, joint, first, middle, end }) => {
    if (!groups.includes(group) || pose.pins?.[joint]) return false;
    if (![first,middle,end].every(id => isConfirmed(marks[id]) && screen[id])) return false;
    const bodySpan = length(vector2(screen[first],screen[middle],aspect))+length(vector2(screen[middle],screen[end],aspect));
    const shift = Math.max(length(vector2(screen[middle],marks[middle],aspect)),length(vector2(screen[end],marks[end],aspect)));
    return shift > Math.max(.028,.16*bodySpan);
  });
  if (!chains.length) return [];

  const raycaster = new Raycaster();
  const normal = camera.getWorldDirection(new Vector3());
  const world = chains.map(chain => ({ ...chain,
    origin:rig.point(chain.base), bend:rig.point(chain.hinge), tip:rig.point(chain.joint),
  })).filter(({origin,bend,tip}) => origin && bend && tip);
  const vectors = angles => parameters.map(({ id,axis,min,max },i) =>
    Number.isFinite(angles[id]?.[axis]) ? MathUtils.clamp(angles[id][axis],min,max) : start[i],
  );
  const seeds = [0,-.32,.32].flatMap(depth => {
    rig.apply(pose);
    const angles = {};
    for (const { joint,middle,end,bend,tip } of world) {
      const offset = depth*rig.size;
      const target = pointAtDepth(camera,raycaster,normal,marks[end],tip,offset);
      const pole = pointAtDepth(camera,raycaster,normal,marks[middle],bend,offset*.5);
      if (!target || !pole) continue;
      const seed = rig.alignBend(joint,pole,target);
      if (seed) Object.assign(angles,seed.joints);
    }
    return Object.keys(angles).length ? [vectors(angles)] : [];
  });
  for (const { joint,middle,end,origin,bend,tip } of world) {
    // Both depths can project to one pixel. Use each chain-length solution as a trial.
    for (const pole of pointsAtReach(camera,raycaster,marks[middle],origin,origin.distanceTo(bend))) {
      for (const target of pointsAtReach(camera,raycaster,marks[end],pole,bend.distanceTo(tip))) {
        rig.apply(pose);
        const seed = rig.alignBend(joint,pole,target);
        if (seed) seeds.push(vectors(seed.joints));
      }
    }
  }
  rig.apply(pose);
  return seeds;
}

function fitCandidates(parameters, residual, start, coldSeeds, alternateSeeds = []) {
  const rolls = parameters.filter(parameter => parameter.property === 'forearmRoll');
  const signs = rolls.length > 1 ? [[1,1],[-1,-1],[1,-1],[-1,1]] : [[1],[-1]];
  const seeds = [start];
  if (rolls.length) {
    for (const direction of signs) {
      seeds.push(parameters.map((parameter, i) => {
        const index = rolls.indexOf(parameter);
        return index < 0 ? start[i] : MathUtils.clamp(start[i]+direction[index]*42, parameter.min, parameter.max);
      }));
    }
  }
  const originalCost = cost(residual(start));
  seeds.push(...coldSeeds.map(values => ({ values, score:cost(residual(values)) }))
    .sort((a,b) => a.score-b.score).slice(0,5).map(({values}) => values));
  seeds.push(...alternateSeeds);
  const candidates = seeds.flatMap(seed => {
    const best = refine(parameters,residual,seed);
    return [1,.75,.5,.25,.125].map(fraction => {
      const values = start.map((value,i) => MathUtils.lerp(value,best[i],fraction));
      return { values, score:cost(residual(values)), fraction };
    });
  });
  return candidates.filter(candidate => candidate.score < originalCost-1e-9)
    .sort((a,b) => a.score-b.score);
}

function soleHeights(rig, side) {
  return rig.supportPoints('foot'+side).map(point => point.y);
}

function feetFloorHeights(rig) {
  return Object.fromEntries(SIDES.map(side => {
    const height = minimumFootHeight(rig,'foot'+side);
    return [side,Number.isFinite(height)?height:null];
  }));
}

function fittingMetrics(action, groups, includeTorso, legSides) {
  const targets = {};
  const metrics = action?.metrics;
  if (!metrics) return targets;
  if (includeTorso) for (const key of ['torsoTiltDeg','torsoLeanDeg','chestYawDeg']) {
    if (Number.isFinite(metrics[key])) targets[key] = metrics[key];
  }
  for (const key of ['footHeightCm','legRiseRatio']) {
    const readings = legSides.filter(side=>Number.isFinite(metrics[key]?.[side]));
    if (readings.length) targets[key] = Object.fromEntries(readings.map(side=>[side,metrics[key][side]]));
  }
  if (legSides.length) for (const key of ['legSpread2DDeg','legSpreadDeg']) {
    if (Number.isFinite(metrics[key])) targets[key] = metrics[key];
  }
  const supportSide = ACTION_SUPPORT[action.support]?.length===1 ? ACTION_SUPPORT[action.support][0] : null;
  if (supportSide && (includeTorso || legSides.includes(supportSide))) for (const key of ['supportTorso2DDeg','supportTorsoDeg']) {
    if (Number.isFinite(metrics[key])) targets[key] = metrics[key];
  }
  if (groups.includes(action.primary) && Number.isFinite(metrics.primaryBend2DDeg)) {
    targets.primaryBend2DDeg = metrics.primaryBend2DDeg;
  }
  return targets;
}

const angleDifference = (value,target) => MathUtils.euclideanModulo(value-target+180,360)-180;

function distanceFromRegions(value, regions) {
  if (!Number.isFinite(value)) return null;
  return regions.map(([min,max]) => value-MathUtils.clamp(value,min,max))
    .reduce((near,distance) => Math.abs(distance)<Math.abs(near)?distance:near);
}

function yawAimSeeds(rig,pose,parameters,start,{facingRegions,exactYaw,readAngle,mirrored=false}) {
  if (!facingRegions && !Number.isFinite(exactYaw)) return [];
  const yawIndices = [parameters.findIndex(({ property }) => property==='yaw'),
    ...['chest','pelvis'].map(joint => parameters.findIndex(({ id,axis }) => id===joint && axis===1))]
    .filter(index=>index>=0);
  if (!yawIndices.length) return [];
  const readYaw = values => {
    rig.apply(withParameters(pose,parameters,values));
    return readAngle();
  };
  const current = readYaw(start);
  if (!Number.isFinite(current)) return [];
  const desired = Number.isFinite(exactYaw) ? (mirrored && exactYaw!==0 ? [exactYaw,-exactYaw] : [exactYaw]) : facingRegions.flatMap(([low,high]) => {
    const center = (low+high)*.5;
    return [center,-center];
  });
  if ((Number.isFinite(exactYaw) && desired.some(target=>Math.abs(angleDifference(current,target))<4)) ||
      (!Number.isFinite(exactYaw) && distanceFromRegions(Math.abs(current),facingRegions)===0)) return [];
  const seeds = [];
  for (const target of desired.sort((a,b)=>Math.abs(angleDifference(current,a))-Math.abs(angleDifference(current,b))).slice(0,2)) {
    for (const order of [yawIndices,yawIndices.slice().reverse()]) {
      const seed = start.slice();
      let actual = current;
      for (const index of order) {
        const { min,max } = parameters[index];
        const old = seed[index];
        const probe = old+5<=max ? old+5 : old-5;
        seed[index] = probe;
        const shifted = readYaw(seed);
        const rate = angleDifference(shifted,actual)/(probe-old);
        seed[index] = Number.isFinite(rate) && Math.abs(rate)>.15
          ? MathUtils.clamp(old-angleDifference(actual,target)/rate,min,max) : old;
        actual = readYaw(seed);
        if (!Number.isFinite(actual) || Math.abs(angleDifference(actual,target))<2) break;
      }
      seeds.push(seed);
    }
  }
  rig.apply(pose);
  return seeds;
}

function reprojectionErrors(selected, points, aspect) {
  const diagonal = Math.hypot(aspect,1);
  return selected.map(({id,mark}) => {
    const point = points[id];
    return {id,error:point?.visible ? Math.hypot((point.x-mark.x)*aspect,point.y-mark.y)/diagonal : Infinity};
  });
}

function reviewReprojection(comparison, selected, points, aspect) {
  const errors = reprojectionErrors(selected,points,aspect);
  const max = errors.length ? Math.max(...errors.map(({error})=>error)) : Infinity;
  const status = !Number.isFinite(max) ? 'review' : max<=MAX_PROJECTED_ACTION_ERROR ? 'pass' : 'conflict';
  const combined = status==='conflict' ? 'conflict' : status==='review' && comparison.status==='pass' ? 'review' : comparison.status;
  const percentage = value => (value*100).toFixed(2)+'%';
  const actual = Number.isFinite(max) ? percentage(max) : errors.length ? '点位不在可用画面内' : '已确认点不足';
  return {...comparison,status:combined,reprojection:{max:Number.isFinite(max)?max:null,limit:MAX_PROJECTED_ACTION_ERROR},
    checks:[...comparison.checks,{id:'reprojection',name:'已确认点最大投影偏差',
      expected:`画面对角线的 ${percentage(MAX_PROJECTED_ACTION_ERROR)} 以内`,actual,status,detail:''}]};
}

function meshBounds(rig) {
  rig.root.updateMatrixWorld(true);
  return Object.fromEntries(MESH_PARTS.flatMap(joint => {
    const bounds = rig.surfaceBounds(joint);
    return bounds ? [[joint,bounds]] : [];
  }));
}

function safety(rig, pose, obstacles) {
  rig.apply(pose);
  const bounds = meshBounds(rig);
  const problems = new Set(reverseBends(readAlignmentState(rig)).map(({chain}) => 'reverse:'+chain.middle));
  for (const wrist of wristWarnings(rig)) problems.add('wrist:'+wrist.joint);
  for (const issue of inspectMeshes([rig])) problems.add('mesh:'+issue.parts.slice().sort().join('/'));
  for (const issue of probeScene([rig], { tolerance: .022 })) {
    if (issue.type !== 'self-overlap') continue;
    const [a,b] = issue.parts.map(joint => ({role:rig.role, joint}));
    if (measureMeshContact([rig], { a,b })?.intersection) problems.add('mesh:'+issue.parts.slice().sort().join('/'));
  }
  for (const { actor, boxes } of obstacles) {
    for (const [partA, boxA] of Object.entries(bounds)) {
      for (const [partB, boxB] of Object.entries(boxes)) {
        if (!boxA.intersectsBox(boxB)) continue;
        const a = { role:rig.role, joint:partA }, b = { role:actor.role, joint:partB };
        if (measureMeshContact([rig,actor], { a,b })?.intersection) problems.add('actor:'+partA+'/'+actor.role+'/'+partB);
      }
    }
  }
  const floor = Object.fromEntries(Object.entries(bounds).map(([joint,box]) => [joint,box.min.y]));
  const soles = Object.fromEntries(SIDES.map(side => [side, floor['foot'+side] ?? Math.min(...soleHeights(rig,side))]));
  const pinErrors = Object.fromEntries(Object.entries(pose.pins ?? {}).map(([joint,target]) =>
    [joint, rig.point(joint)?.distanceTo(new Vector3().fromArray(target)) ?? Infinity],
  ));
  return { problems, floor, soles, pinErrors };
}

function newSafetyIssues(baseline, candidate, support, explicitSupport) {
  const problems = [...candidate.problems].filter(problem => !baseline.problems.has(problem));
  for (const [joint, after] of Object.entries(candidate.floor)) {
    if (after < Math.min(-.010, (baseline.floor[joint] ?? 0)-.004)) problems.push('floor:'+joint);
  }
  for (const side of SIDES) {
    const before = baseline.soles[side], after = candidate.soles[side];
    if (!Object.hasOwn(candidate.floor,'foot'+side) && after < Math.min(-.010, before-.004)) problems.push('floor:foot'+side);
    const supported = explicitSupport ? after >= -.010 && after <= .026 : after <= Math.max(.026,before+.019);
    if (support.has(side) && !supported) problems.push('support:'+side);
  }
  for (const [joint,error] of Object.entries(candidate.pinErrors)) {
    if (error > Math.max(.022,(baseline.pinErrors[joint] ?? 0)+.004)) problems.push('pin:'+joint);
  }
  return problems;
}

export function fitAlignment(rig, pose, shotCamera, aspect, marks = {}, { group = 'all', actors = [], supportFeet, definition } = {}) {
  const previous = rig.pose;
  const camera = cameraFor(shotCamera, aspect);
  try {
    rig.apply(pose);
    rig.root.updateMatrixWorld(true);
    const before = snapshot(rig, camera, aspect, marks);
    const groups = group === 'all' ? before.coverage.all.readyGroups : GROUPS[group];
    if (!groups || !before.coverage[group].ready) {
      return { ok:false, reason:'缺少该区域的确认点，尚不能拟合', before, issues:before.issues };
    }
    const action = definition?.locked && definition.enabled!==false ? definition : null;
    const actionSupport = action ? ACTION_SUPPORT[action.support] : undefined;
    const requestedSupport = supportFeet===undefined ? actionSupport : supportFeet;
    const explicitSupport = requestedSupport !== undefined;
    if (explicitSupport && (!Array.isArray(requestedSupport) || requestedSupport.some(side => !SIDES.includes(side)))) {
      return { ok:false, reason:'支撑脚选择无效', before, issues:before.issues };
    }
    const includeTorso = groups.includes('torso');
    const allowAbdomen = includeTorso && before.coverage.torso.abdomen.ready;
    const selected = fitPoints(marks,groups,allowAbdomen).filter(({id})=>before.points[id]);
    const ids = selected.map(({id}) => id);
    const projectionIds = action ? [...new Set([...ids,...actionPointIds(action)])] : ids;
    const targetMetrics = action?.metrics;
    const legSides = SIDES.filter(side=>groups.includes('leg'+side));
    const optimizeMetrics = fittingMetrics(action,groups,includeTorso,legSides);
    const activeFacing = includeTorso && action && FACING_REGIONS[action.facing];
    const activeTilt = includeTorso && action && TILT_REGIONS[action.torso];
    const otherPelvis = interactionPelvis(rig,action,actors);
    const activeInteraction = includeTorso && otherPelvis && ['observed','inferred'].includes(action.interaction.evidence)
      ? action.interaction : null;
    const relativeRegions = activeInteraction && INTERACTION_REGIONS[activeInteraction.facing];
    const exactRelativeYaw = activeInteraction?.angleDeg;
    const readRelativeAngle = () => measureActionInteraction({rig,otherPelvis});
    const initialRelative = activeInteraction && readRelativeAngle();
    const solveRelativeFacing = Number.isFinite(initialRelative?.angleDeg) && (relativeRegions || Number.isFinite(exactRelativeYaw));
    const relativeMismatch = relativeRegions && initialRelative.facing!==activeInteraction.facing;
    const exactCameraYaw = targetMetrics?.chestYawDeg;
    const allowRootYaw = group==='all' && includeTorso && (Number.isFinite(exactCameraYaw) ||
      solveRelativeFacing && (Number.isFinite(exactRelativeYaw) || relativeMismatch));
    const params = parametersFor(pose,groups,marks,allowRootYaw,allowAbdomen);
    const start = params.map(parameter => parameter.value);
    const obstacles = actors.filter(actor => actor !== rig && actor.root.visible)
      .map(actor => ({ actor, boxes:meshBounds(actor) }));
    const baseline = safety(rig, pose, obstacles);
    const support = new Set(explicitSupport ? requestedSupport : SIDES.filter(side => Math.abs(baseline.soles[side]) < .026));
    const grounded = actionSupport ? [] : [...support].map(side => {
      const offset = explicitSupport && Number.isFinite(baseline.soles[side]) ? baseline.soles[side] : 0;
      return [side, soleHeights(rig,side).map(height => height-offset)];
    });
    const coldSeeds = coldStartSeeds(rig,pose,camera,groups,marks,before.points,aspect,params,start);
    const markedHands = SIDES.filter(side => groups.includes('arm'+side) && readyHand(marks,side))
      .map(side => [side, handDirections(marks,side,aspect)]).filter(([, hand]) => hand);
    const residualAt = (metricWeight,pointWeights={},prioritizeAllMetrics=true) => values => {
      rig.apply(withParameters(pose,params,values));
      const projected = projectPoints(rig,camera,projectionIds);
      const result = selected.flatMap(({ id,mark }) => {
        const point = projected[id];
        const weight = (pointWeights[id] ?? 1)*(id==='abdomen' ? 1.7 : /^(elbow|wrist)/.test(id) ? 1.13 : 1);
        return point ? [(point.x-mark.x)*aspect*weight, (point.y-mark.y)*weight] : [1,1];
      });
      for (const [side, source] of markedHands) {
        const actual = handDirections(projected,side,aspect);
        result.push((source.signedWidth-(actual?.signedWidth ?? 0))*1.35,
          (source.alongLength-(actual?.alongLength ?? 0))*.8);
      }
      for (const [side, heights] of grounded) {
        soleHeights(rig,side).forEach((value,i) => result.push((value-heights[i])*.6));
      }
      if (action) {
        const fitSupport = actionSupport && legSides.length;
        const footFloorHeights = fitSupport || optimizeMetrics.footHeightCm ? feetFloorHeights(rig) : {};
        const actual = measureActionMetrics({rig,camera,aspect,points:projected,footFloorHeights,
          support:action.support,primary:action.primary});
        const torso = projected.pelvis && projected.chest ? length(vector2(projected.pelvis,projected.chest,aspect)) : 0;
        for (const { key, delta, normalized } of metricComparisons(optimizeMetrics,actual)) {
          if (!prioritizeAllMetrics && AMPLITUDE_METRICS.has(key)) continue;
          // A ratio far from the target is poorly conditioned when the torso is foreshortened.
          let error = normalized ?? 4;
          if (key==='legRiseRatio' && Number.isFinite(delta)) {
            error = delta*torso*28;
            if (metricWeight>ACTION_WEIGHTS[0]) error += MathUtils.clamp(normalized,-2,2);
          }
          result.push(error*metricWeight);
        }
        if (fitSupport) for (const side of legSides) {
          const height = footFloorHeights[side];
          result.push((!Number.isFinite(height) ? .16 : support.has(side) ? height : Math.min(0,height-.044))*.65);
        }
        if (activeFacing && !Number.isFinite(exactCameraYaw)) {
          result.push((distanceFromRegions(Math.abs(actual.chestYawDeg),activeFacing) ?? 45)*metricWeight/12);
        }
        if (activeTilt && !Number.isFinite(targetMetrics?.torsoTiltDeg)) {
          result.push((distanceFromRegions(actual.torsoTiltDeg,activeTilt) ?? 20)*metricWeight/6);
        }
        if (solveRelativeFacing) {
          const angle = readRelativeAngle().angleDeg;
          if (relativeRegions) result.push((distanceFromRegions(angle,relativeRegions) ?? 45)*metricWeight/12);
          if (Number.isFinite(exactRelativeYaw)) {
            const error = Number.isFinite(angle) ? (angle-exactRelativeYaw)/ACTION_INTERACTION_TOLERANCE : 4;
            result.push(error*metricWeight);
          }
        }
      }
      const regularization = coldSeeds.length ? .0015 : .004;
      return result.concat(values.map((value,i) => (value-start[i])/params[i].scale*regularization));
    };
    const solveCameraFacing = includeTorso && (activeFacing || Number.isFinite(exactCameraYaw));
    const alternateSeeds = [];
    if (solveCameraFacing || solveRelativeFacing) {
      const yawSeeds = [];
      if (solveCameraFacing) yawSeeds.push(...yawAimSeeds(rig,pose,params,start,
        {facingRegions:activeFacing,exactYaw:exactCameraYaw,readAngle:()=>measureActionMetrics({rig,camera,aspect}).chestYawDeg}));
      if (solveRelativeFacing) yawSeeds.push(...yawAimSeeds(rig,pose,params,start,
        {facingRegions:relativeRegions,exactYaw:exactRelativeYaw,readAngle:()=>readRelativeAngle().signedAngleDeg,mirrored:true}));
      const score = residualAt(ACTION_WEIGHTS[0]);
      const ranked = seeds => seeds.map(values=>({values,cost:cost(score(values))})).sort((a,b)=>a.cost-b.cost);
      const seedChains = values => {
        const oriented = withParameters(pose,params,values);
        rig.apply(oriented);
        const orientedPoints = projectPoints(rig,camera,ids);
        return [values,...coldStartSeeds(rig,oriented,camera,groups,marks,orientedPoints,aspect,params,values)];
      };
      for (const {values} of ranked(yawSeeds).slice(0,2)) coldSeeds.push(...seedChains(values));
      if (solveRelativeFacing && relativeRegions && Number.isFinite(exactRelativeYaw) && !Number.isFinite(exactCameraYaw)) {
        // The middle of the accepted region can start a different limb solution from the exact relative angle.
        const regional = yawAimSeeds(rig,pose,params,start,
          {facingRegions:relativeRegions,readAngle:()=>readRelativeAngle().signedAngleDeg});
        const limbs = ranked(regional).slice(0,2).flatMap(({values})=>seedChains(values));
        alternateSeeds.push(...ranked(limbs).slice(0,2).map(({values})=>values));
      }
    }
    const assess = candidate => {
      rig.apply(candidate);
      const report = actionReview(action,rig,camera,aspect,feetFloorHeights(rig),otherPelvis);
      return hasQuantitativeAction(action) ? reviewReprojection(report,selected,projectPoints(rig,camera,ids),aspect) : report;
    };
    const candidateResult = (candidate,fraction,geometryCheck,comparison) => {
      const after = snapshot(rig,camera,aspect,marks);
      return {pose:candidate,before,after,fraction,groupsFitted:groups,
        geometry:{supportFeet:[...support],footFloorHeights:geometryCheck.soles,
          ...(allowAbdomen && {abdomenOptimized:true})},issues:after.issues,...(comparison && {comparison})};
    };
    let rejected = [];
    let passing;
    let diagnostic;
    let diagnosticValues;
    let diagnosticIssues = Infinity;
    const phases = (action ? ACTION_WEIGHTS : [0]).map(weight=>({weight,full:true}));
    if (Object.keys(optimizeMetrics).some(key=>AMPLITUDE_METRICS.has(key))) {
      // Explore another starting solution when correlated angular objectives settle into a worse projection.
      phases.push({weight:ACTION_WEIGHTS[0],full:false});
    }
    for (const {weight:metricWeight,full} of phases) {
      const seeds = diagnosticValues ? [...coldSeeds,diagnosticValues] : coldSeeds;
      const candidates = fitCandidates(params,residualAt(metricWeight,{},full),start,seeds,alternateSeeds);
      if (action) candidates.push({values:start,fraction:0});
      for (const { values,fraction } of candidates) {
        const candidate = withParameters(pose,params,values);
        let comparison;
        let issuesCount = 0;
        if (action) {
          comparison = assess(candidate);
          issuesCount = comparison.checks.filter(({status})=>status!=='pass').length;
          if (!fraction && !issuesCount) continue;
          if (issuesCount && issuesCount>=diagnosticIssues) continue;
          if (!issuesCount && passing && comparison.reprojection.max>=passing.comparison.reprojection.max) continue;
        }
        const candidateSafety = safety(rig,candidate,obstacles);
        const problems = newSafetyIssues(baseline,candidateSafety,support,explicitSupport);
        if (problems.some(problem=>!issuesCount || !problem.startsWith('support:'))) {
          rejected = problems;
          continue;
        }
        let result = candidateResult(candidate,fraction,candidateSafety,comparison);
        if (!action || comparison.status==='pass') {
          if (!full || comparison?.reprojection?.max>REFINE_PROJECTION_ERROR) {
            const pointWeights = full ? Object.fromEntries(reprojectionErrors(selected,result.after.points,aspect).map(({id,error})=>
              [id,1+Math.min(2,error/REFINE_PROJECTION_ERROR)])) : {};
            const refined = withParameters(pose,params,refine(params,residualAt(metricWeight,pointWeights),values));
            const refinedReport = assess(refined);
            if (refinedReport.status==='pass' && refinedReport.reprojection.max<comparison.reprojection.max) {
              const refinedSafety = safety(rig,refined,obstacles);
              if (!newSafetyIssues(baseline,refinedSafety,support,explicitSupport).length) {
                result = candidateResult(refined,fraction,refinedSafety,refinedReport);
              }
            }
          }
          if (!(result.comparison?.reprojection?.max>REFINE_PROJECTION_ERROR)) return {ok:true,...result};
          passing = result;
          continue;
        }
        diagnostic = result;
        if (fraction) diagnosticValues = values;
        diagnosticIssues = issuesCount;
      }
    }
    if (passing) return {ok:true,...passing};
    if (diagnostic) {
      const reason = '未找到同时符合确认点与动作定义的安全姿态，当前预览仅供复核';
      return {ok:false,diagnostic:true,reason,...diagnostic};
    }
    const reason = rejected.length ? '拟合会引入穿模、反关节或失去支撑' : '当前姿态在关节范围内未找到更近的拟合';
    const issues = rejected.length ? [...before.issues,{ type:'geometry', group, message:reason, problems:rejected }] : before.issues;
    return { ok:false, reason, before, issues };
  } finally {
    rig.apply(previous);
  }
}
