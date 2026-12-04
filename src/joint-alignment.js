
import { Quaternion, Vector3 } from 'three';

export const LIMB_ALIGNMENT_CHAINS = [
  { start: 'upperArmL', middle: 'forearmL', end: 'handL', kind: 'elbow', label: '左肘' },
  { start: 'upperArmR', middle: 'forearmR', end: 'handR', kind: 'elbow', label: '右肘' },
  { start: 'thighL', middle: 'shinL', end: 'footL', kind: 'knee', label: '左膝' },
  { start: 'thighR', middle: 'shinR', end: 'footR', kind: 'knee', label: '右膝' },
];

const degrees = radians => radians * 180 / Math.PI;
const hingeAxis = new Vector3(1, 0, 0);
const fingersForward = new Vector3(0, 1, 0);
const palmFace = new Vector3(0, 0, 1);
const reverseFlexThreshold = -3;

const up = new Vector3(0, 1, 0);
const anatomyForward = new Vector3(0, 0, 1);
const epsilon = 1e-8;

function across(vector, axis) {
  return vector.clone().addScaledVector(axis, -vector.dot(axis));
}

export function readJointDirection(rig, chain) {
  const { start, middle, end, kind } = chain;
  const node = rig.nodes.get(middle);
  const bind = rig.bind.get(middle);
  const origin = rig.point(start);
  const center = rig.point(middle);
  const tip = rig.point(end);
  if (!node?.parent || !bind || !origin || !center || !tip) return null;
  const upper = center.clone().sub(origin);
  const lower = tip.clone().sub(center);
  const span = tip.clone().sub(origin);
  if (Math.min(upper.lengthSq(), lower.lengthSq(), span.lengthSq()) < epsilon) return null;

  const limbLength = upper.length() + lower.length();
  const extension = Math.min(1,span.length() / limbLength);
  const arm = upper.clone().normalize();
  lower.normalize();
  const chord = span.normalize();
  // Read the hinge before the lower bone's pose, so a twisted knee or elbow cannot rotate its own baseline.
  const parentRotation = rig.jointParentQuaternion?.(middle, new Quaternion()) ?? node.parent.getWorldQuaternion(new Quaternion());
  const hinge = hingeAxis.clone().applyQuaternion(bind.toNative).applyQuaternion(bind.quat)
    .applyQuaternion(parentRotation);
  const normal = across(hinge, arm);
  if (normal.lengthSq() < epsilon) return null;
  normal.normalize();
  const expected = normal.clone().cross(arm).multiplyScalar(kind === 'elbow' ? -1 : 1);
  const along = arm.dot(lower);
  const sideways = normal.dot(lower);
  const flex = degrees(Math.atan2(expected.dot(lower), along));
  const bend = degrees(arm.angleTo(lower));
  const pole = across(upper, chord);
  const plane = across(lower, arm);
  const readable = bend >= 15 && pole.length() >= .019 * rig.size;
  const planeAngle = readable ? degrees(expected.angleTo(plane)) : null;
  const offAxis = degrees(Math.asin(Math.max(-1, Math.min(1, sideways))));
  const actualPole = readable ? pole.normalize() : null;
  const expectedPole = readable ? across(expected, chord).negate().normalize() : null;

  const face = anatomyForward.clone().applyQuaternion(node.getWorldQuaternion(new Quaternion()));
  let toe = null;
  let toeAngle = null;
  let toeBasis = null;
  if (kind === 'knee') {
    const [heel, toePoint] = rig.supportPoints(end);
    if (heel && toePoint) {
      const soleHeight = Math.min(heel.y, toePoint.y);
      const level = Math.abs(toePoint.y - heel.y) <= .065 * rig.size;
      const flat = across(actualPole ?? face, up);
      const heading = across(toePoint.sub(heel), up);
      if (soleHeight >= -.03 * rig.size && soleHeight <= .045 * rig.size && level &&
          flat.length() >= .32 && heading.length() >= .07 * rig.size) {
        toe = heading.normalize();
        toeAngle = degrees(flat.angleTo(toe));
        toeBasis = readable ? 'pole' : 'face';
      }
    }
  }
  return { origin, center, tip, upper, lower, limbLength, extension, bend, flex, planeAngle, offAxis,
    toeAngle, toeBasis, actualPole, expectedPole, toe, face };
}

export function readAlignmentState(rig) {
  const values = {};
  for (const chain of LIMB_ALIGNMENT_CHAINS) {
    const direction = readJointDirection(rig, chain);
    const parent = rig.nodes.get(chain.start)?.parent;
    if (!direction || !parent) continue;
    const inverse = parent.getWorldQuaternion(new Quaternion()).invert();
    const upper = direction.upper.clone().applyQuaternion(inverse);
    const lower = direction.lower.clone().applyQuaternion(inverse);
    const plane = upper.clone().normalize().cross(lower);
    values[chain.middle] = { ...direction, upper, plane: plane.length() >= .27 ? plane.normalize() : null };
  }
  return values;
}

export function readWristStates(rig) {
  return Object.fromEntries(['L', 'R'].map(side => [side, readWristAlignment(rig, side)]));
}

export function directionIssues(alignment) {
  return LIMB_ALIGNMENT_CHAINS.flatMap(chain => {
    const direction = alignment[chain.middle];
    if (!direction) return [];
    const { planeAngle, offAxis, toeAngle, toeBasis } = direction;
    const plane = planeAngle != null && planeAngle > 35 && Math.abs(offAxis) > 8 ? planeAngle : null;
    const toeThreshold = toeBasis === 'face' ? 60 : 45;
    const toe = toeAngle != null && toeAngle > toeThreshold ? toeAngle : null;
    if (plane == null && toe == null) return [];
    return [{ chain, plane, toe, toeBasis, score:Math.max((plane ?? 0) / 35, (toe ?? 0) / toeThreshold) }];
  });
}

export function readTorsoAlignment(rig) {
  const hip = rig.point('pelvis');
  const left = rig.point('upperArmL');
  const right = rig.point('upperArmR');
  if (!hip || !left || !right) return null;
  const forward = id => {
    const bind = rig.bind.get(id);
    const node = rig.nodes.get(id);
    return bind && node ? across(anatomyForward.clone().applyQuaternion(bind.toNative)
      .applyQuaternion(node.getWorldQuaternion(new Quaternion())), up).normalize() : null;
  };
  const hipsForward = forward('pelvis');
  const torsoForward = forward('chest');
  const axis = left.lerp(right, .5).sub(hip);
  if (!hipsForward || !torsoForward || axis.lengthSq() < epsilon) return null;
  const hipsSide = up.clone().cross(hipsForward);
  const height = axis.dot(up);
  return {
    tilt:degrees(axis.angleTo(up)),
    forward:degrees(Math.atan2(axis.dot(hipsForward), height)),
    side:degrees(Math.atan2(axis.dot(hipsSide), height)),
    twist:degrees(Math.atan2(up.dot(hipsForward.clone().cross(torsoForward)), hipsForward.dot(torsoForward))),
  };
}

export function collectExtensions(rig, alignment) {
  const hip = rig.point('pelvis');
  if (!hip) return {};
  const inverse = rig.root.getWorldQuaternion(new Quaternion()).invert();
  return Object.fromEntries(LIMB_ALIGNMENT_CHAINS.flatMap(chain => {
    const direction = alignment[chain.middle];
    if (!direction) return [];
    const reach = direction.tip.clone().sub(hip).applyQuaternion(inverse).divideScalar(direction.limbLength);
    return [[chain.middle, { extension:direction.extension, reach }]];
  }));
}

export function extendedKeyframes(samples, fps, cuts = []) {
  const peaks = [];
  const radius = Math.max(2, Math.round(fps / 6));
  const boundaries = [1, ...cuts.filter(frame => frame > 1 && frame <= samples.length), samples.length + 1];
  for (const chain of LIMB_ALIGNMENT_CHAINS) {
    const joint = chain.middle;
    let active = null, shot = 0;
    for (let i = 0; i < samples.length; i++) {
      const frame = i + 1;
      if (frame === boundaries[shot + 1]) {
        shot++;
        active = null;
      }
      const current = samples[i][joint];
      if (!current || current.extension < .955) continue;
      let motion = 0, lowest = current.extension;
      for (let j = Math.max(boundaries[shot]-1,i-radius); j <= Math.min(boundaries[shot+1]-2,i+radius); j++) {
        const sample = samples[j][joint];
        if (!sample) continue;
        motion = Math.max(motion, current.reach.distanceTo(sample.reach));
        lowest = Math.min(lowest, sample.extension);
      }
      const change = current.extension - lowest;
      // Ignore static straight limbs, while keeping wide swings with nearly constant extension.
      if (motion < .16 && change < .055) continue;
      const score = current.extension + Math.min(.3,motion) * .12;
      if (!active || frame-active.last > radius) {
        active = { first:frame, last:frame, frame, chain, extension:current.extension, score };
        peaks.push(active);
      }
      active.last = frame;
      if (score > active.score) Object.assign(active, { frame, extension:current.extension, score });
    }
  }
  return peaks;
}

export function reverseBends(alignment) {
  return LIMB_ALIGNMENT_CHAINS.flatMap(chain => {
    const flex = alignment[chain.middle]?.flex;
    return Number.isFinite(flex) && flex < reverseFlexThreshold ? [{ chain, flex }] : [];
  });
}

// Compare the posed distal segment to a clearly vertical segment in the source camera.
export function referenceBendDirections(alignment, nodes, projectPoint) {
  return LIMB_ALIGNMENT_CHAINS.flatMap(chain => {
    const side = chain.middle.at(-1);
    const start = nodes[(chain.kind === 'elbow' ? 'elbow' : 'knee') + side];
    const end = nodes[(chain.kind === 'elbow' ? 'wrist' : 'ankle') + side];
    const measured = alignment[chain.middle];
    if (!start || !end || !measured) return [];
    const vertical = end[1] - start[1];
    if (Math.abs(vertical) < Math.max(18, Math.abs(end[0] - start[0]))) return [];
    const startInShot = projectPoint(measured.center);
    const endInShot = projectPoint(measured.tip);
    if (!startInShot || !endInShot) return [];
    const current = endInShot[1] - startInShot[1];
    const signedRise = current * Math.sign(vertical);
    if (signedRise > 4) return [];
    return [{ chain, expectedUp: vertical < 0, current, score: 1 + Math.max(0, -signedRise) / 18 }];
  });
}

function screenSegment(a, b, minLength) {
  if (!a || !b) return null;
  const x = b[0] - a[0], y = b[1] - a[1];
  const length = Math.hypot(x, y);
  return length >= minLength ? [x / length, y / length] : null;
}

function screenTurn(a, b) {
  return degrees(Math.atan2(a[0] * b[1] - a[1] * b[0], a[0] * b[0] + a[1] * b[1]));
}

// Compare the same anatomical chain in the shot camera. A screen-space mismatch
// is evidence for review, independent of the rig's signed hinge angle in 3D.
export function referenceArmDirections(alignment, wrists, nodes, projectPoint) {
  const issues = [];
  for (const side of ['L', 'R']) {
    const joint = 'forearm' + side;
    const arm = alignment[joint];
    if (!arm) continue;
    const sourceElbow = nodes['elbow' + side], sourceWrist = nodes['wrist' + side];
    const elbow = projectPoint(arm.center), wrist = projectPoint(arm.tip);
    const sourceLower = screenSegment(sourceElbow, sourceWrist, 18);
    const posedLower = screenSegment(elbow, wrist, 12);
    if (sourceLower && posedLower) {
      const sourceUpper = screenSegment(nodes['shoulder' + side], sourceElbow, 18);
      const posedUpper = screenSegment(projectPoint(arm.origin), elbow, 12);
      const expected = sourceUpper ? screenTurn(sourceUpper, sourceLower) : 0;
      const current = posedUpper ? screenTurn(posedUpper, posedLower) : 0;
      // The sign is unstable when the projected segments are almost collinear.
      const readable = angle => Math.abs(angle) >= 24 && Math.abs(angle) <= 156;
      const difference = Math.abs(screenTurn(sourceLower, posedLower));
      const rise = sourceWrist[1] - sourceElbow[1];
      const lostSlope = Math.abs(rise) >= 14 && Math.abs(sourceLower[1]) >= .30 &&
        posedLower[1] * Math.sign(rise) <= .08 && difference >= 17;
      if (readable(expected) && readable(current) && expected * current < 0) {
        issues.push({ joint, type:'elbow-turn', score:1 + Math.min(Math.abs(expected), Math.abs(current)) / 90 });
      } else if (difference >= 55) {
        issues.push({ joint, type:'forearm-direction', difference, score:difference / 55 });
      } else if (lostSlope) {
        issues.push({ joint, type:'forearm-slope', expectedUp:rise < 0, score:1 + difference / 55 });
      }
    }
    const hand = wrists[side];
    const sourceHand = screenSegment(sourceWrist, nodes['fingertip' + side], 12);
    if (!hand || !sourceHand) continue;
    const tip = projectPoint(arm.tip.clone().addScaledVector(hand.fingers, arm.limbLength * .25));
    const posedHand = screenSegment(wrist, tip, 9);
    if (!posedHand) continue;
    const difference = Math.abs(screenTurn(sourceHand, posedHand));
    if (difference >= 45) issues.push({ joint:hand.joint, type:'hand-direction', difference, score:difference / 45 });
  }
  return issues;
}

export function readWristAlignment(rig, side) {
  const handId = 'hand' + side;
  const forearmId = 'forearm' + side;
  const hand = rig.nodes.get(handId);
  const forearm = rig.nodes.get(forearmId);
  if (!hand || !forearm) return null;
  const forearmAxis = rig.point(handId).sub(rig.point(forearmId)).normalize();
  if (forearmAxis.lengthSq() < 1e-8) return null;
  const handRotation = hand.getWorldQuaternion(new Quaternion());
  const handAxis = fingersForward.clone().applyQuaternion(handRotation);
  const forearmFace = palmFace.clone().applyQuaternion(forearm.getWorldQuaternion(new Quaternion()));
  forearmFace.addScaledVector(forearmAxis, -forearmFace.dot(forearmAxis)).normalize();
  // Remove the bend before comparing the two marked faces along the hand axis.
  forearmFace.applyQuaternion(new Quaternion().setFromUnitVectors(forearmAxis, handAxis));
  const palm = palmFace.clone().applyQuaternion(handRotation);
  const twist = degrees(Math.atan2(forearmFace.clone().cross(palm).dot(handAxis), forearmFace.dot(palm)));
  return { joint:handId, bend:degrees(forearmAxis.angleTo(handAxis)), twist, palm, fingers:handAxis };
}

export function wristWarnings(rig, wrists = readWristStates(rig)) {
  return Object.values(wrists).flatMap(wrist => {
    if (!wrist) return [];
    const score = Math.max(wrist.bend / 50, Math.abs(wrist.twist) / 40);
    return score > 1 ? [{ ...wrist, score }] : [];
  });
}

export function alignmentChanges(previous, current, next, fps) {
  const step = Math.max(.45, Math.min(2, 24 / fps));
  const results = [];
  for (const chain of LIMB_ALIGNMENT_CHAINS) {
    const id = chain.middle;
    const before = previous[id], instant = current[id], after = next[id];
    if (!before || !instant || !after) continue;
    const chord = before.upper.clone().lerp(after.upper, .5);
    const deviation = instant.upper.distanceTo(chord);
    const centerRatio = deviation / (instant.upper.length() * .28 * step);
    let angle = null;
    if (before.plane && instant.plane && after.plane) {
      const expected = before.plane.clone().add(after.plane);
      if (expected.lengthSq() > .4) angle = degrees(instant.plane.angleTo(expected.normalize()));
      const stepAngle = degrees(instant.plane.angleTo(before.plane));
      if (stepAngle > 105) angle = Math.max(angle ?? 0, stepAngle);
    }
    const planeRatio = (angle ?? 0) / (49 * step);
    if (centerRatio > 1 || planeRatio > 1) {
      results.push({ chain, centimeters: deviation * 100, planeAngle: angle, score: Math.max(centerRatio, planeRatio) });
    }
  }
  return results;
}

