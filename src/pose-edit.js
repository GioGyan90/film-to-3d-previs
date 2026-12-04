import { Quaternion, Vector3 } from 'three';
import { LIMB_ALIGNMENT_CHAINS, readAlignmentState, reverseBends } from './joint-alignment.js';
import { thighTorsoIntersections } from './mesh-check.js';
import { JOINTS, minimumFootHeight, probeScene } from './rig.js';

const byJoint = new Map(LIMB_ALIGNMENT_CHAINS.flatMap(chain => [
  [chain.middle,chain], [chain.end,chain],
]));
const byProximal = new Map(LIMB_ALIGNMENT_CHAINS.map(chain => [chain.start, chain]));
const hipLimitAxes = new Map(JOINTS.filter(({id}) => id.startsWith('thigh')).map(({id, limits}) => [id, limits]));
const midpointTolerance = .025;

export function proximalLimbPoint(rig, joint) {
  const chain = byProximal.get(joint);
  if (!chain) return null;
  const origin = rig?.point(joint);
  const end = rig?.point(chain.middle);
  return origin && end ? origin.lerp(end, .5) : null;
}

function proximalOverlaps(rig, chain) {
  const parts = [chain.start, chain.middle, chain.end];
  return probeScene([rig]).filter(issue => issue.type === 'self-overlap' && issue.parts.some(part => parts.includes(part)))
    .map(issue => issue.parts.slice().sort().join(':'));
}

function expandedHipRange(joint, angles) {
  // The added forward and outward range can bring the distal thigh into the torso.
  const outward = joint.endsWith('L') ? angles[2] : -angles[2];
  return angles[0] < -118 || outward > 62;
}

function hipDragLimit(joint, angles, pivot, midpoint, target, distance) {
  if (distance <= midpointTolerance) return null;
  const radius = pivot.distanceTo(midpoint);
  const desired = target.clone().sub(pivot).setLength(radius).add(pivot);
  if (desired.distanceTo(midpoint) <= midpointTolerance) return null;

  const [flex, turn, spread] = hipLimitAxes.get(joint);
  const limits = [];
  if (angles[0] === flex[0]) limits.push('前抬');
  if (angles[0] === flex[1]) limits.push('后伸');
  if (turn.includes(angles[1])) limits.push('转向');
  if (spread.includes(angles[2])) {
    const outward = joint.endsWith('L') ? angles[2] > 0 : angles[2] < 0;
    limits.push(outward ? '外展' : '内收');
  }
  return limits.length ? `已到髋部${limits.join('、')}限位，距目标 ${(distance * 100).toFixed(1)} cm` : null;
}

function solveProximalTarget(rig, base, chain, worldTarget) {
  const { start: joint, middle, end, kind } = chain;
  if (!rig?.hasJoint(joint) || !rig.hasJoint(middle) || !rig.hasJoint(end) ||
      worldTarget?.length !== 3 || typeof worldTarget.every !== 'function' || !worldTarget.every(Number.isFinite)) {
    return {reason:'当前关节没有可用的拖动目标'};
  }
  const leg = kind === 'knee';
  if (leg && base.pins?.[end]) return {reason:'该侧支撑脚已锁定，请先在「支撑脚与手型」解锁'};

  rig.apply(base);
  const floorBefore = leg ? minimumFootHeight(rig,end) : 0;
  const overlaps = new Set(proximalOverlaps(rig,chain));
  const isReversed = () => reverseBends(readAlignmentState(rig)).some(entry => entry.chain.middle === middle);
  const alreadyReversed = isReversed();
  const target = new Vector3().fromArray(worldTarget);
  // The midpoint and distal joint give the same axis from this bone's pivot.
  const angles = rig.aimJoint(joint,middle,target);
  if (!angles) return {reason:'当前关节范围无法到达目标'};
  const updated = { ...base, joints: { ...base.joints, [joint]: angles } };
  rig.apply(updated);

  let reason;
  if (leg && minimumFootHeight(rig,end) < Math.min(-.012,floorBefore-.005)) reason = '该方向会让鞋底进入地面';
  else if (!alreadyReversed && isReversed()) reason = '该方向会引入反关节';
  else if (proximalOverlaps(rig,chain).some(pair => !overlaps.has(pair))) reason = '该方向会让肢体与自身重叠';
  if (reason) {
    rig.apply(base);
    return {reason};
  }

  if (leg && expandedHipRange(joint, angles)) {
    const intersections = thighTorsoIntersections(rig, joint);
    if (intersections.length) {
      rig.apply(base);
      const previous = thighTorsoIntersections(rig, joint);
      const blocked = intersections.find(part => !previous.includes(part));
      if (blocked) return {reason:'该方向会让大腿穿入' + (blocked === 'chest' ? '胸廓' : '骨盆')};
      rig.apply(updated);
    }
  }

  const midpoint = proximalLimbPoint(rig, joint);
  const distance = midpoint.distanceTo(target);
  const limit = leg && hipDragLimit(joint, angles, rig.point(joint), midpoint, target, distance);
  return {pose:updated, distance, ...(limit ? {reason:limit} : {})};
}

export function solveRootTarget(rig, base, worldTarget) {
  if (!rig || !worldTarget.every(Number.isFinite)) return {reason:'当前角色没有可用的移动目标'};
  rig.apply(base);
  const feet = ['footL', 'footR'];
  const priorY = Math.min(...feet.map(joint=>minimumFootHeight(rig,joint)));
  const pins = feet.filter(joint => base.pins?.[joint]);
  const previous = new Set(reverseBends(readAlignmentState(rig)).map(({chain}) => chain.middle));
  const updated = {...base, position:worldTarget.slice()};
  if (!pins.length && Number.isFinite(priorY)) {
    const floor = Math.min(0, priorY);
    updated.position[1] = Math.max(updated.position[1], base.position[1] - priorY + floor);
  }
  rig.apply(updated);
  if (pins.some(joint => rig.point(joint).distanceTo(new Vector3().fromArray(base.pins[joint])) > .022)) {
    return {reason:'超出支撑脚能保持的位置'};
  }
  if (feet.some(joint=>minimumFootHeight(rig,joint)<Math.min(-.012,priorY-.005))) {
    return {reason:'该方向会让鞋底进入地面'};
  }
  if (reverseBends(readAlignmentState(rig)).some(({chain}) => !previous.has(chain.middle))) {
    return {reason:'该方向会引入反关节'};
  }
  return {pose:updated, distance:rig.root.position.distanceTo(new Vector3().fromArray(worldTarget))};
}

export function solvePoseTarget(rig, base, joint, worldTarget, { movePin = false } = {}) {
  const proximal = byProximal.get(joint);
  if (proximal) return solveProximalTarget(rig,base,proximal,worldTarget);
  const chain = byJoint.get(joint);
  if (!chain || !rig?.hasJoint(joint) || !worldTarget.every(Number.isFinite)) {
    return {reason:'当前关节没有可用的拖动目标'};
  }
  const bend = joint === chain.middle;
  const foot = chain.kind === 'knee';
  const endpoint = chain.end;
  if (!bend && base.pins?.[endpoint] && !movePin) {
    return {reason:'该脚踝已锁定，请先在「支撑脚与手型」解锁'};
  }

  rig.apply(base);
  const endpointBefore = rig.point(endpoint);
  const floorBefore = foot ? minimumFootHeight(rig,endpoint) : 0;
  const alreadyReversed = reverseBends(readAlignmentState(rig))
    .some(entry => entry.chain.middle === chain.middle);
  const node = rig.nodes.get(endpoint);
  const orientation = node.getWorldQuaternion(new Quaternion());
  const side = endpoint.at(-1);
  if (!foot) {
    rig.rollForearm(side, -(base.forearmRoll?.[side] ?? 0));
    rig.root.updateWorldMatrix(true, true);
  }

  const target = new Vector3().fromArray(worldTarget);
  const desired = target.clone();
  if (!bend && foot && Number.isFinite(floorBefore)) {
    desired.y = Math.max(desired.y, endpointBefore.y - floorBefore);
  }
  const result = bend
    ? rig.alignBend(endpoint, desired, base.pins?.[endpoint] ?? endpointBefore)
    : rig.reach(endpoint, desired, rig.point(chain.middle));
  if (!result) return {reason:'当前关节范围无法到达目标'};

  const updated = structuredClone(base);
  Object.assign(updated.joints, result.joints);
  if (!bend && updated.pins?.[endpoint]) updated.pins[endpoint] = result.point.toArray();
  rig.apply(updated);
  if (bend || foot) {
    const local = node.parent.getWorldQuaternion(new Quaternion()).invert().multiply(orientation);
    updated.joints[endpoint] = rig.angles(endpoint, local);
    rig.apply(updated);
  }

  if (bend && rig.point(endpoint).distanceTo(endpointBefore) > (base.pins?.[endpoint] ? .004 : .022)) {
    return {reason:'当前角度无法在保持末端的同时重排弯曲平面'};
  }
  if (foot && minimumFootHeight(rig,endpoint)<Math.min(-.012,floorBefore-.005)) {
    return {reason:'该方向会让鞋底进入地面'};
  }
  if (!alreadyReversed && reverseBends(readAlignmentState(rig)).some(entry => entry.chain.middle === chain.middle)) {
    return {reason:'该方向会引入反关节'};
  }
  return {pose:updated, distance:rig.point(joint).distanceTo(target)};
}
