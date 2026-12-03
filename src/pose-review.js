import { Quaternion, Vector3 } from 'three';
import { LIMB_ALIGNMENT_CHAINS, readJointDirection, readWristAlignment } from './joint-alignment.js';

const up = new Vector3(0, 1, 0);
const anterior = new Vector3(0, 0, 1);
const precision = value => Number(value.toFixed(5));
const packed = vector => vector?.toArray().map(precision) ?? null;

export const reviewAxes = {
  world: 'Three.js right-handed, Y up, metres',
  local: 'Pelvis origin, X anatomical left, Y up, Z forward. Point distance divided by mean leg length.',
};

const pairedNodes = ['L', 'R'].flatMap(side => [
  ['shoulder'+side, 'upperArm'+side], ['elbow'+side, 'forearm'+side], ['wrist'+side, 'hand'+side],
  ['hip'+side, 'thigh'+side], ['knee'+side, 'shin'+side], ['ankle'+side, 'foot'+side],
]);

export function poseVectorNodes(rig) {
  const basis = Object.fromEntries(pairedNodes.map(([name,joint]) => [name,rig.point(joint)]));
  const shoulderCenter = basis.shoulderL && basis.shoulderR ? basis.shoulderL.clone().lerp(basis.shoulderR,.5) : null;
  return { pelvis:rig.point('pelvis'), shoulderCenter, head:rig.point('head'), ...basis };
}

export function chestFacing(rig) {
  const chest = rig.nodes.get('chest');
  const chestBind = rig.bind.get('chest');
  return chest && chestBind ? anterior.clone().applyQuaternion(chestBind.toNative)
    .applyQuaternion(chest.getWorldQuaternion(new Quaternion())) : null;
}

export function poseVectorSnapshot(rig) {
  const nodes = poseVectorNodes(rig);
  const { pelvis, shoulderCenter } = nodes;
  const vectors = Object.fromEntries(LIMB_ALIGNMENT_CHAINS.map(chain => [chain.middle,readJointDirection(rig,chain)]));
  const legs = [vectors.shinL, vectors.shinR].filter(Boolean);
  const scale = legs.length ? legs.reduce((length, leg) => length+leg.limbLength,0) / legs.length : null;
  let left = nodes.hipL && nodes.hipR ? nodes.hipL.clone().sub(nodes.hipR) : null;
  if (left) {
    left.y = 0;
    if (left.lengthSq() < 1e-8) left = null;
  }
  left?.normalize();
  const front = left?.clone().cross(up);
  const localize = point => {
    if (!pelvis || !left || !front || !scale) return null;
    const relative = point.clone().sub(pelvis).divideScalar(scale);
    return [relative.dot(left),relative.y,relative.dot(front)].map(precision);
  };
  const limbs = Object.fromEntries(Object.entries(vectors).flatMap(([joint,state]) => state ? [[joint,{
    extension:precision(state.extension), flexionDeg:precision(state.bend),
    upper:packed(state.upper.clone().normalize()), lower:packed(state.lower),
    surfaceForward:packed(state.face), bendDirection:packed(state.actualPole), hingeDirection:packed(state.expectedPole),
  }]] : []));
  const hands = Object.fromEntries(['L','R'].flatMap(side => {
    const wrist = readWristAlignment(rig,side);
    return wrist ? [[side,{
      fingers:packed(wrist.fingers), palm:packed(wrist.palm),
      bendDeg:precision(wrist.bend), relativeTwistDeg:precision(wrist.twist), grip:rig.pose.fists[side],
      thumbOpposition:rig.pose.thumbs?.[side] ?? 0,
    }]] : [];
  }));
  const feet = Object.fromEntries(['L','R'].flatMap(side => {
    const [heel, toe] = rig.supportPoints('foot'+side);
    return heel && toe ? [[side,{
      heel:packed(heel), toe:packed(toe), forward:packed(toe.clone().sub(heel).normalize()),
      soleGuideHeight:precision(Math.min(heel.y,toe.y)),
    }]] : [];
  }));
  const populated = Object.entries(nodes).filter(([,point]) => point);
  return {
    worldNodes: Object.fromEntries(populated.map(([id,point]) => [id,packed(point)])),
    localNodes: Object.fromEntries(populated.map(([id,point]) => [id,localize(point)])),
    meanLegLength: scale == null ? null : precision(scale),
    torso: {
      up:packed(pelvis && shoulderCenter ? shoulderCenter.clone().sub(pelvis).normalize() : null),
      forward:packed(chestFacing(rig)), pelvisForward:packed(front),
    },
    limbs, hands, feet,
  };
}
