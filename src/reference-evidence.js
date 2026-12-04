import { Quaternion, Vector3 } from 'three';
import { chestFacing } from './pose-review.js';
import { EVIDENCE_VALUES } from './reference-evidence-types.js';

export { EXPERIMENT_EVIDENCE } from './reference-evidence-fixtures.js';
export { EVIDENCE_TYPES, EVIDENCE_VALUES } from './reference-evidence-types.js';

const JOINT_BY_FACING = { 'chest-facing': 'chest', 'pelvis-facing': 'pelvis', 'head-facing': 'head' };
const axisX = new Vector3(1, 0, 0);
const axisY = new Vector3(0, 1, 0);
const axisZ = new Vector3(0, 0, 1);
const directionTolerance = 0.07;
const contactTolerance = 0.018;
const clearOfGround = 0.04;
const cm = value => String(Math.round(value * 100)) + ' cm';

function facingVector(rig, joint) {
  if (joint === 'chest') return chestFacing(rig);
  const node = rig.nodes.get(joint);
  const binding = rig.bind.get(joint);
  return node && binding ? axisZ.clone().applyQuaternion(binding.toNative)
    .applyQuaternion(node.getWorldQuaternion(new Quaternion())) : null;
}

function compareFacing(rig, camera, record, joint) {
  const facing = facingVector(rig, joint);
  const pivot = rig.point(joint);
  if (!facing || !pivot) return { status: 'review', observed: '白模缺少该部位的朝向' };
  const cameraRotation = camera.getWorldQuaternion(new Quaternion());
  const horizontal = facing.dot(axisX.clone().applyQuaternion(cameraRotation));
  const vertical = facing.dot(axisY.clone().applyQuaternion(cameraRotation));
  const viewNormal = camera.isOrthographicCamera ? axisZ.clone().applyQuaternion(cameraRotation)
    : camera.getWorldPosition(new Vector3()).sub(pivot).normalize();
  const toward = facing.dot(viewNormal);
  const checks = { left: [-horizontal], right: [horizontal], toward: [toward], away: [-toward],
    'left-down': [-horizontal, -vertical], 'right-down': [horizontal, -vertical] };
  const expected = checks[record.expected];
  const horizontalLabel = Math.abs(horizontal) <= directionTolerance ? '' : horizontal > 0 ? '右' : '左';
  const verticalLabel = Math.abs(vertical) <= directionTolerance ? '' : vertical > 0 ? '上' : '下';
  const imageLabel = horizontalLabel || verticalLabel ? '朝画面' + horizontalLabel + verticalLabel : '画面内方向接近中性';
  const depthLabel = Math.abs(toward) <= directionTolerance ? '接近侧面' : toward > 0 ? '朝向镜头' : '背向镜头';
  const status = expected.some(component => component < -directionTolerance) ? 'conflict'
    : expected.every(component => component > directionTolerance) ? 'pass' : 'review';
  return { status, observed: imageLabel + ' · ' + depthLabel };
}

const armHeightJoints = { shoulder: 'upperArm', elbow: 'forearm', wrist: 'hand' };
const armHeightLabels = { shoulder: '肩', elbow: '肘', wrist: '腕' };
export const ARM_HEIGHT_POINTS = Object.keys(armHeightJoints);

export function armHeightScreenPoints(rig, camera, side) {
  if (!rig || !camera || (side !== 'L' && side !== 'R')) return null;
  const points = {};
  for (const label of ARM_HEIGHT_POINTS) {
    const projected = rig.point(armHeightJoints[label] + side)?.clone().project(camera);
    if (!projected?.toArray().every(value => Number.isFinite(value) && Math.abs(value) <= 1)) return null;
    points[label] = { x: (projected.x + 1) / 2, y: (1 - projected.y) / 2 };
  }
  return points;
}

function compareArmHeight(rig, camera, record) {
  const source = Object.fromEntries((record.points ?? []).map(point => [point.label, point]));
  const missing = ARM_HEIGHT_POINTS.filter(label => !Number.isFinite(source[label]?.y) || source[label].y < 0 || source[label].y > 1);
  if (missing.length) {
    return { status: 'missing', observed: '原片缺少' + missing.map(label => armHeightLabels[label]).join('、') + '点' };
  }
  const actual = armHeightScreenPoints(rig, camera, record.type.at(-1));
  if (!actual) return { status: 'review', observed: '白模肩肘腕有点未能投影在成片画面内' };
  // Compare both the image rows and the rise/fall within the limb. A parallel shift alone cannot explain a bend mismatch.
  const delta = ARM_HEIGHT_POINTS.map(label => actual[label].y - source[label].y);
  const segments = [['shoulder', 'elbow'], ['elbow', 'wrist']].map(([a, b]) => ({
    label: armHeightLabels[a] + '→' + armHeightLabels[b],
    source: source[b].y - source[a].y,
    actual: actual[b].y - actual[a].y,
  }));
  const inferred = record.certainty === 'inferred';
  const rowTolerance = inferred ? .026 : .018;
  const segmentTolerance = inferred ? .024 : .018;
  const signTolerance = inferred ? .013 : .009;
  const rowConflict = delta.some(value => Math.abs(value) > rowTolerance);
  const segmentConflict = segments.some(({ source, actual }) => (
    Math.abs(actual - source) > segmentTolerance ||
    Math.min(Math.abs(source), Math.abs(actual)) > signTolerance && source * actual < 0
  ));
  const describe = value => Math.abs(value) < .002 ? '齐平' : (value > 0 ? '低 ' : '高 ') + (Math.abs(value) * 100).toFixed(1) + '%';
  const rows = delta.map((value, index) => armHeightLabels[ARM_HEIGHT_POINTS[index]] + describe(value)).join('、');
  const rises = segments.map(segment => segment.label + ' 原片' + describe(segment.source) + ' / 白模' + describe(segment.actual));
  return { status: rowConflict || segmentConflict ? 'conflict' : 'pass', observed: '白模相对原片 ' + rows + ' · ' + rises.join(' · ') + '（占画高）' };
}

function footMidpoint(rig, side) {
  const [heel, toe] = rig.supportPoints('foot' + side);
  return heel && toe ? heel.clone().lerp(toe, 0.5) : null;
}

const depthMeasurements = {
  'near-side': { part: '肩', point: (rig, side) => rig.point('upperArm' + side) },
  'knee-depth': { part: '膝', point: (rig, side) => rig.point('shin' + side) },
  'foot-depth': { part: '脚', point: footMidpoint },
};

function compareDepth(rig, camera, record) {
  const { part, point } = depthMeasurements[record.type];
  const left = point(rig, 'L');
  const right = point(rig, 'R');
  if (!left || !right) return { status: 'review', observed: '白模缺少成对' + part + '点' };
  const difference = left.clone().sub(right).dot(camera.getWorldDirection(new Vector3()));
  if (Math.abs(difference) <= 0.025) return { status: 'review', observed: '两' + part + '光轴深度接近（差 ' + cm(Math.abs(difference)) + '）' };
  const near = difference < 0 ? 'L' : 'R';
  return {
    status: near === record.expected ? 'pass' : 'conflict',
    observed: (near === 'L' ? '左' : '右') + part + '更近（差 ' + cm(Math.abs(difference)) + '）',
  };
}

export function footSupportFromMarkers(heel, toe, floorY = 0) {
  if (!heel || !toe) return { state: 'unknown', heelHeight: null, toeHeight: null };
  const heelHeight = heel.y - floorY;
  const toeHeight = toe.y - floorY;
  const isContact = height => height <= contactTolerance;
  const isAir = height => height > clearOfGround;
  let state = 'unknown';
  if (Math.min(heelHeight, toeHeight) < -contactTolerance) state = 'sole-low';
  else if (isContact(heelHeight) && isContact(toeHeight)) state = 'flat';
  else if (isAir(heelHeight) && isContact(toeHeight)) state = 'toe';
  else if (isContact(heelHeight) && isAir(toeHeight)) state = 'heel';
  else if (isAir(heelHeight) && isAir(toeHeight)) state = 'air';
  return { state, heelHeight, toeHeight };
}

function compareSupport(rig, record) {
  const [heel, toe] = rig.supportPoints('foot' + record.type.at(-1));
  const { state, heelHeight, toeHeight } = footSupportFromMarkers(heel, toe);
  if (!heel || !toe) return { status: 'review', observed: '白模足底缺少参考点' };
  const observed = '足底参考点离地 · 跟 ' + cm(heelHeight) + ' · 尖 ' + cm(toeHeight);
  if (state === 'sole-low') return { status: 'conflict', observed: observed + ' · 足底参考点穿地' };
  if (state === 'unknown') return { status: 'review', observed: observed + ' · 接地状态待核' };
  return { status: state === record.expected ? 'pass' : 'conflict', observed: observed + ' · ' + EVIDENCE_VALUES[record.type][state] };
}

function reviewFootSpacing(rig, other, record) {
  if (!other?.root?.visible) return { status: 'review', observed: '对方角色未选定或未入场' };
  const side = record.otherSide;
  if (side !== 'L' && side !== 'R') return { status: 'review', observed: '请从相邻帧确认对方参与的腿' };
  const left = footMidpoint(rig, 'L');
  const right = footMidpoint(rig, 'R');
  const otherFoot = footMidpoint(other, side);
  if (!left || !right || !otherFoot) return { status: 'review', observed: '白模脚位数据不全' };
  const baseline = right.clone().sub(left).setY(0);
  if (baseline.lengthSq() < 0.0004) return { status: 'review', observed: '两只脚的地面中点接近' };
  const offset = otherFoot.clone().sub(left).setY(0);
  const fraction = offset.dot(baseline) / baseline.lengthSq();
  const distance = offset.addScaledVector(baseline, -fraction).length();
  return { status: 'review', observed: '对方脚位沿双脚连线的投影在 ' + Math.round(fraction * 100) + '%（左 0%，右 100%） · 距线 ' + cm(distance) + ' · 腿部前后和净距待核' };
}

export function evaluateEvidence(rigMap, camera, record) {
  const rig = rigMap[record.role];
  const joint = JOINT_BY_FACING[record.type];
  if (!Object.hasOwn(EVIDENCE_VALUES[record.type] ?? {}, record.expected)) return { status: 'missing', observed: '尚未填写原片关系' };
  if (record.certainty === 'unknown') return { status: 'review', observed: '原片关系未确认' };
  if (!rig?.root?.visible) return { status: 'review', observed: '该角色在白模本帧不可见' };
  if (record.type === 'occluded-limb') return { status: 'review', observed: '被遮挡的部位需用邻帧和辅助机位复核' };
  if (record.type === 'leg-spacing') return reviewFootSpacing(rig, record.otherRole ? rigMap[record.otherRole] : null, record);
  if (record.type === 'support-L' || record.type === 'support-R') return compareSupport(rig, record);
  if (!camera) return { status: 'review', observed: '成片机位未就绪' };
  if (record.type === 'arm-height-L' || record.type === 'arm-height-R') return compareArmHeight(rig, camera, record);
  return joint ? compareFacing(rig, camera, record, joint) : compareDepth(rig, camera, record);
}
