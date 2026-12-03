import * as THREE from 'three';

const JOINT_DATA = [
  ['pelvis', '骨盆', '躯干', [-35, 40], [-45, 45], [-35, 35]],
  ['chest', '胸廓', '躯干', [-50, 50], [-65, 65], [-45, 45]],
  ['neck', '颈部', '躯干', [-35, 40], [-45, 45], [-33, 33]],
  ['head', '头部', '躯干', [-48, 55], [-76, 76], [-38, 38]],
  ['upperArmL', '左肩', '左臂', [-145, 55], [-105, 105], [-80, 110]],
  ['forearmL', '左肘', '左臂', [-145, 6], [-22, 22], [-28, 28]],
  ['handL', '左腕', '左臂', [-72, 72], [-48, 48], [-36, 36]],
  ['upperArmR', '右肩', '右臂', [-145, 55], [-105, 105], [-110, 80]],
  ['forearmR', '右肘', '右臂', [-145, 6], [-22, 22], [-28, 28]],
  ['handR', '右腕', '右臂', [-72, 72], [-48, 48], [-36, 36]],
  ['thighL', '左髋', '左腿', [-118, 45], [-48, 48], [-43, 62]],
  ['shinL', '左膝', '左腿', [-5, 147], [-8, 8], [-7, 7]],
  ['footL', '左踝', '左腿', [-45, 59], [-20, 20], [-33, 33]],
  ['thighR', '右髋', '右腿', [-118, 45], [-48, 48], [-62, 43]],
  ['shinR', '右膝', '右腿', [-5, 147], [-8, 8], [-7, 7]],
  ['footR', '右踝', '右腿', [-45, 59], [-20, 20], [-33, 33]],
];

export const JOINTS = JOINT_DATA.map(([id, label, group, ...limits]) => ({ id, label, group, limits }));

const BY_ID = Object.fromEntries(JOINTS.map((joint) => [joint.id, joint]));
const SIDES = ['L', 'R'];
const EXTREMITIES = {
  handL: ['upperArmL', 'forearmL', 'handL'],
  handR: ['upperArmR', 'forearmR', 'handR'],
  footL: ['thighL', 'shinL', 'footL'],
  footR: ['thighR', 'shinR', 'footR'],
};
const DEG = Math.PI / 180;
const AXES_ORDER = 'YZX';
const UP = new THREE.Vector3(0, 1, 0);
const FORWARD = new THREE.Vector3(0, 0, 1);
const RIGHT = new THREE.Vector3(1, 0, 0);
const EPSILON = 1e-8;

const finite = (value, fallback = 0) => (Number.isFinite(value) ? value : fallback);
const clamp = THREE.MathUtils.clamp;
const roleName = (role) => ({ blue: '蓝方', red: '红方' })[role] ?? role;
const jointName = (id) => BY_ID[id]?.label ?? id;

export function createPose() {
  return { position: [0, 0, 0], yaw: 0, joints: {}, fists: { L: 0, R: 0 } };
}

export function clampJoint(id, angles = []) {
  const limits = BY_ID[id]?.limits;
  return [0, 1, 2].map((axis) => {
    const value = finite(angles?.[axis]);
    return limits ? clamp(value, ...limits[axis]) : value;
  });
}

function asVector(value) {
  if (value?.isVector3) return value.clone();
  if (Array.isArray(value) && value.length === 3 && value.every(Number.isFinite)) {
    return new THREE.Vector3(...value);
  }
  return null;
}

function firstNamed(model, names) {
  for (const name of names) {
    if (typeof name !== 'string') continue;
    const node = model.getObjectByName(name);
    if (node) return node;
  }
  return null;
}

/**
 * World basis is +Y up, +Z character facing, +X anatomical left at zero yaw.
 * Edit angles use this neutral character basis even when a GLB bone has
 * a different local orientation. They are local deltas, inherited by children.
 */
export class ActorRig {
  constructor(role, model, map = {}) {
    this.role = role;
    this.model = model;
    this.root = new THREE.Group();
    this.root.name = role === 'blue' ? 'Blue actor' : 'Red actor';
    this.root.add(model);
    this.root.updateWorldMatrix(true, true);
    this.nodes = new Map();
    this.joints = this.nodes;
    this.bind = new Map();
    const names = map?.joints ?? map?.nodes ?? map ?? {};
    for (const { id } of JOINTS) {
      const entry = names[id];
      const mapped = Array.isArray(entry) ? entry : [entry?.name ?? entry];
      const node = firstNamed(model, [...mapped, id]);
      if (!node) continue;
      this.nodes.set(id, node);
      this.bind.set(id, {
        quat: node.quaternion.clone(),
        toNative: node.getWorldQuaternion(new THREE.Quaternion()).invert(),
      });
    }
    this.missing = JOINTS.map(({ id }) => id).filter((id) => id !== 'neck' && !this.hasJoint(id));
    this.forearmAxes = new Map();
    for (const side of SIDES) {
      const id = 'forearm' + side;
      const forearm = this.nodes.get(id);
      const wrist = this.point('hand' + side);
      if (forearm && wrist) this.forearmAxes.set(side, forearm.worldToLocal(wrist.clone()).normalize());
      this.alignBendFrame(id, wrist);
      this.alignBendFrame('hand' + side, asVector(map?.rest?.['hand' + side]?.end));
      this.alignBendFrame('shin' + side, this.point('foot' + side));
    }
    this.fingers = new Map();
    this.configureFingers(map?.fingers, map?.rest);
    this.pose = createPose();
    this.limitIssues = [];
    this.pinned = [];

    const pelvis = this.point('pelvis');
    this.size = pelvis && pelvis.y > 0.1 ? clamp(pelvis.y / 0.92, 0.4, 3) : 1;
    this.soles = new Map();
    this.restShapes = new Map();
    this.configureShapes(map);
    for (const side of SIDES) {
      const ankleId = 'foot' + side;
      const ankle = this.point(ankleId);
      if (!ankle) continue;
      const bounds = map?.surfaces?.[ankleId]?.bounds;
      const low = asVector(bounds?.min);
      const high = asVector(bounds?.max);
      const base = new THREE.Vector3(ankle.x, low?.y ?? 0, high?.z ?? ankle.z + 0.16 * this.size);
      const heel = new THREE.Vector3(ankle.x, low?.y ?? 0, low?.z ?? ankle.z - 0.06 * this.size);
      const node = this.nodes.get(ankleId);
      this.soles.set(ankleId, [node.worldToLocal(heel), node.worldToLocal(base)]);
    }
  }

  alignBendFrame(id, end) {
    const bind = this.bind.get(id);
    const start = this.point(id);
    if (!bind || !start || !end) return;
    const axis = start.sub(end).normalize();
    const bend = axis.clone().cross(FORWARD).normalize();
    if (bend.lengthSq() < EPSILON) return;
    const forward = bend.clone().cross(axis).normalize();
    const basis = new THREE.Matrix4().makeBasis(bend, axis, forward);
    bind.toNative.multiply(new THREE.Quaternion().setFromRotationMatrix(basis));
  }

  configureShapes(map) {
    for (const id of ['head', 'chest', 'pelvis']) {
      const node = this.nodes.get(id);
      const bounds = map?.surfaces?.[id]?.bounds;
      const low = asVector(bounds?.min);
      const high = asVector(bounds?.max);
      if (!node || !low || !high) continue;
      const extent = high.clone().sub(low);
      const midpoint = low.clone().lerp(high, 0.5);
      const radius = id === 'head'
        ? Math.min(extent.x, extent.z) * 0.5
        : Math.sqrt(extent.x * extent.z) * 0.5;
      const halfSpan = Math.max(0, extent.y * 0.5 - radius * 0.75);
      this.restShapes.set(id, {
        radius,
        a: node.worldToLocal(midpoint.clone().addScaledVector(UP, -halfSpan)),
        b: node.worldToLocal(midpoint.clone().addScaledVector(UP, halfSpan)),
      });
    }
    for (const side of SIDES) {
      const id = 'hand' + side;
      const node = this.nodes.get(id);
      const rest = map?.rest?.[id];
      const start = asVector(rest?.position);
      const end = asVector(rest?.end);
      if (!node || !start || !end) continue;
      this.restShapes.set(id, {
        radius: 0.043 * this.size,
        a: node.worldToLocal(start.clone().lerp(end, 0.2)),
        b: node.worldToLocal(start.clone().lerp(end, 0.95)),
      });
    }
  }

  configuredShape(id) {
    const node = this.nodes.get(id);
    const rest = this.restShapes.get(id);
    return node && rest ? {
      actor: this.role, part: id, radius: rest.radius,
      a: node.localToWorld(rest.a.clone()), b: node.localToWorld(rest.b.clone()),
    } : null;
  }

  configureFingers(mapping = {}, rest = {}) {
    for (const side of SIDES) {
      const nodes = [];
      const list = mapping?.[side] ?? mapping?.[side === 'L' ? 'left' : 'right'];
      const groups = Array.isArray(list) ? list : Object.values(list ?? {}).flat();
      for (const entry of groups) {
        const node = firstNamed(this.model, [entry?.name ?? entry]);
        if (node) nodes.push(node);
      }
      if (!nodes.length) {
        this.model.traverse((node) => {
          const nameSide = node.name.match(/^(?:thumb|index|middle|ring|pinky|little)\d{0,2}([LR])$/i)?.[1]?.toUpperCase();
          if (nameSide === side) nodes.push(node);
        });
      }
      const joints = [...new Set(nodes)].map((node) => ({
        node,
        rest: node.quaternion.clone(),
        range: /^thumb/i.test(node.name) ? 0.48 : 1.08,
      }));
      this.configureThumb(side, joints, rest);
      this.fingers.set(side, joints);
    }
  }

  configureThumb(side, joints, rest) {
    const hand = this.nodes.get('hand' + side);
    const base = joints.find(({ node }) => node.name === 'thumb01' + side);
    const tip = joints.find(({ node }) => node.name === 'thumb02' + side);
    const end = asVector(rest['thumb02' + side]?.end);
    if (!hand || !base || !tip || !end || base.node.parent !== hand || tip.node.parent !== base.node) return;

    const radial = Math.sign(base.node.position.x);
    if (!radial) return;
    // Close the thumb toward the palm, then turn its tip across the outside of the index finger.
    const openBase = tip.node.position.clone().applyQuaternion(base.rest).normalize();
    const closedBase = new THREE.Vector3(radial * .10, .57, .81).normalize();
    base.opposed = new THREE.Quaternion().setFromUnitVectors(openBase, closedBase).multiply(base.rest);

    const openTip = base.node.worldToLocal(end).sub(tip.node.position).normalize();
    const closedTip = new THREE.Vector3(-radial * .76, .64, .13).normalize()
      .applyQuaternion(base.opposed.clone().invert());
    tip.opposed = new THREE.Quaternion().setFromUnitVectors(openTip, closedTip).multiply(tip.rest);
  }

  hasJoint(id) {
    return this.nodes.has(id);
  }

  point(id, target = new THREE.Vector3()) {
    return this.nodes.get(id)?.getWorldPosition(target) ?? null;
  }

  actorAxis(axis) {
    return axis.clone().applyQuaternion(this.root.getWorldQuaternion(new THREE.Quaternion()));
  }

  setJoint(id, angles) {
    const bind = this.bind.get(id);
    if (!bind) return;
    const [x, y, z] = clampJoint(id, angles).map((value) => value * DEG);
    const delta = new THREE.Quaternion().setFromEuler(new THREE.Euler(x, y, z, AXES_ORDER));
    this.nodes.get(id).quaternion.copy(bind.quat).multiply(bind.toNative)
      .multiply(delta).multiply(bind.toNative.clone().invert());
  }

  rollForearm(side, angle) {
    const axis = this.forearmAxes.get(side);
    if (axis && angle) this.nodes.get('forearm' + side).quaternion.multiply(
      new THREE.Quaternion().setFromAxisAngle(axis, clamp(angle, -80, 80) * DEG),
    );
  }

  angles(id, localQuaternion) {
    const bind = this.bind.get(id);
    const delta = bind.toNative.clone().invert().multiply(bind.quat.clone().invert())
      .multiply(localQuaternion).multiply(bind.toNative).normalize();
    const angle = new THREE.Euler().setFromQuaternion(delta, AXES_ORDER);
    return clampJoint(id, [angle.x / DEG, angle.y / DEG, angle.z / DEG]);
  }

  apply(pose = createPose()) {
    this.pose = pose;
    this.limitIssues = [];
    this.pinned = [];
    const movement = [0, 1, 2].map((axis) => finite(pose.position?.[axis]));
    this.root.position.set(...movement);
    this.root.rotation.set(0, finite(pose.yaw) * DEG, 0);
    for (const id of this.nodes.keys()) {
      const requested = pose.joints?.[id] ?? [];
      const valid = clampJoint(id, requested);
      if (valid.some((angle, axis) => Number.isFinite(requested[axis]) && angle !== requested[axis])) {
        this.limitIssues.push({
          type: 'joint-limit', severity: 'warning', actors: [this.role], joint: id,
          message: roleName(this.role) + jointName(id) + '超出设定角度',
        });
      }
      this.setJoint(id, valid);
    }
    for (const side of SIDES) {
      this.rollForearm(side, finite(pose.forearmRoll?.[side]));
      const amount = clamp(finite(pose.fists?.[side]), 0, 1);
      const thumb = clamp(finite(pose.thumbs?.[side]), 0, 1);
      for (const { node, rest, range, opposed } of this.fingers.get(side)) {
        node.quaternion.copy(rest).multiply(new THREE.Quaternion().setFromAxisAngle(RIGHT, amount * range));
        if (opposed && thumb) node.quaternion.slerp(opposed, thumb);
      }
    }
    this.root.updateWorldMatrix(true, true);
    for (const id of Object.keys(EXTREMITIES)) {
      const target = asVector(pose.pins?.[id]);
      if (!target) continue;
      const distance = this.point(id)?.distanceTo(target);
      if (distance !== undefined && distance <= .003) {
        this.pinned.push({ id, target, distance });
        continue;
      }
      const foot = id.startsWith('foot') ? this.nodes.get(id) : null;
      const orientation = foot?.getWorldQuaternion(new THREE.Quaternion());
      const solution = this.reach(id, target);
      if (!solution) continue;
      if (foot && orientation) {
        const local = foot.parent.getWorldQuaternion(new THREE.Quaternion()).invert().multiply(orientation);
        this.setJoint(id, this.angles(id, local));
        this.root.updateWorldMatrix(true, true);
      }
      this.pinned.push({ id, target, distance: solution.distance });
    }
    return this;
  }

  aimJoint(proximalId, distalId, destination) {
    const bone = this.nodes.get(proximalId);
    const base = this.point(proximalId);
    const current = this.point(distalId).sub(base);
    const next = destination.clone().sub(base);
    if (current.lengthSq() < EPSILON || next.lengthSq() < EPSILON) return null;
    const twist = new THREE.Quaternion().setFromUnitVectors(current.normalize(), next.normalize());
    const world = twist.multiply(bone.getWorldQuaternion(new THREE.Quaternion()));
    const parentInverse = bone.parent.getWorldQuaternion(new THREE.Quaternion()).invert();
    const angles = this.angles(proximalId, parentInverse.multiply(world));
    this.setJoint(proximalId, angles);
    this.root.updateWorldMatrix(true, true);
    return angles;
  }

  /**
   * Fit the current arm or leg to a world-space target, with an optional world
   * pole point. Caller can commit the returned local angles to a keyframe.
   */
  reach(joint, destination, pole) {
    const chain = EXTREMITIES[joint];
    const target = asVector(destination);
    if (!target || !chain || chain.some((id) => !this.hasJoint(id))) return null;
    const [start, bend, end] = chain.map((id) => this.point(id));
    const first = start.distanceTo(bend);
    const second = bend.distanceTo(end);
    const axis = target.clone().sub(start);
    if (axis.lengthSq() < EPSILON || first < 0.01 || second < 0.01) return null;
    const distance = clamp(axis.length(), Math.abs(first - second) + 0.0001, first + second - 0.0001);
    axis.normalize();
    const wanted = start.clone().addScaledVector(axis, distance);
    const polePoint = asVector(pole);
    const natural = this.actorAxis(FORWARD).multiplyScalar(joint.startsWith('foot') ? 1 : -1);
    const bendDirection = bend.clone().sub(start);
    const candidates = polePoint ? [polePoint.sub(start)] : [natural, bendDirection, natural.clone().negate()];
    const along = (first * first - second * second + distance * distance) / (2 * distance);
    const height = Math.sqrt(Math.max(0, first * first - along * along));
    const originals = chain.slice(0, 2).map((id) => this.nodes.get(id).quaternion.clone());
    let best = null;
    for (const direction of candidates) {
      direction.addScaledVector(axis, -direction.dot(axis));
      if (direction.lengthSq() < EPSILON) continue;
      const middle = start.clone().addScaledVector(axis, along).addScaledVector(direction.normalize(), height);
      const firstAngles = this.aimJoint(chain[0], chain[1], middle);
      const secondAngles = this.aimJoint(chain[1], chain[2], wanted);
      const point = this.point(joint);
      const error = point.distanceTo(target);
      if (firstAngles && secondAngles && (!best || error + 0.002 < best.distance)) {
        best = { point, distance: error, joints: { [chain[0]]: firstAngles, [chain[1]]: secondAngles } };
      }
      chain.slice(0, 2).forEach((id, i) => this.nodes.get(id).quaternion.copy(originals[i]));
      this.root.updateWorldMatrix(true, true);
      if (error < 0.003) break;
    }
    if (best) {
      for (const id of chain.slice(0, 2)) this.setJoint(id, best.joints[id]);
      this.root.updateWorldMatrix(true, true);
    }
    return best;
  }

  alignBend(endpoint, pole, pinnedTarget) {
    const chain = EXTREMITIES[endpoint];
    const node = this.nodes.get(endpoint);
    if (!chain || !node) return null;
    const target = asVector(pinnedTarget) ?? this.point(endpoint);
    const orientation = node.getWorldQuaternion(new THREE.Quaternion());
    const solution = this.reach(endpoint, target, pole);
    if (!solution) return null;
    const local = node.parent.getWorldQuaternion(new THREE.Quaternion()).invert().multiply(orientation);
    const angles = this.angles(endpoint, local);
    this.setJoint(endpoint, angles);
    this.root.updateWorldMatrix(true, true);
    return {
      center: this.point(chain[1]),
      distance: solution.distance,
      joints: { ...solution.joints, [endpoint]: angles },
    };
  }

  supportPoints(id) {
    const node = this.nodes.get(id);
    const sole = this.soles.get(id);
    return node && sole ? sole.map((point) => node.localToWorld(point.clone())) : [];
  }

  capsule(part, a, b, radius) {
    if (!a || !b) return null;
    return { actor: this.role, part, a, b, radius: radius * this.size };
  }

  colliders() {
    const scale = this.size;
    const head = this.point('head');
    const pelvis = this.point('pelvis');
    const center = this.point('chest');
    const neck = this.point('neck') ?? head;
    const bodies = [];
    const append = (...args) => {
      const shape = this.capsule(...args);
      if (shape) bodies.push(shape);
    };
    const configuredHead = this.configuredShape('head');
    const configuredChest = this.configuredShape('chest');
    const configuredPelvis = this.configuredShape('pelvis');
    if (configuredHead) {
      bodies.push(configuredHead);
    } else if (head) {
      const axis = this.actorAxis(UP);
      append('head', head.clone().addScaledVector(axis, 0.045 * scale),
        head.clone().addScaledVector(axis, 0.115 * scale), 0.105);
    }
    if (configuredChest) {
      bodies.push(configuredChest);
    } else if (center && neck) append('chest', center.clone().lerp(neck, 0.2), center.clone().lerp(neck, 0.73), 0.135);
    if (configuredPelvis) {
      bodies.push(configuredPelvis);
    } else if (pelvis && center) append('pelvis', pelvis, pelvis.clone().lerp(center, 0.4), 0.118);

    for (const side of SIDES) {
      for (const [part, distal, radius, trimStart, trimEnd] of [
        ['upperArm', 'forearm', 0.071, 0.16, 0.94],
        ['forearm', 'hand', 0.055, 0.07, 0.93],
        ['thigh', 'shin', 0.082, 0.12, 0.94],
        ['shin', 'foot', 0.066, 0.1, 0.93],
      ]) {
        const a = this.point(part + side);
        const b = this.point(distal + side);
        if (a && b) append(part + side, a.clone().lerp(b, trimStart), a.clone().lerp(b, trimEnd), radius);
      }
      const handShape = this.configuredShape('hand' + side);
      const hand = this.point('hand' + side);
      const elbow = this.point('forearm' + side);
      if (handShape) {
        bodies.push(handShape);
      } else if (hand && elbow) {
        const to = hand.clone().sub(elbow).normalize();
        append('hand' + side, hand.clone().addScaledVector(to, 0.014 * scale),
          hand.clone().addScaledVector(to, 0.11 * scale), 0.045);
      }
      const sole = this.supportPoints('foot' + side);
      if (sole.length) {
        const up = this.actorAxis(UP).multiplyScalar(0.048 * scale);
        append('foot' + side, sole[0].add(up), sole[1].add(up), 0.052);
      }
    }
    return bodies;
  }
}

// Closest points on two finite segments, including point-shaped segments.
function closest(a, b) {
  const d1 = a.b.clone().sub(a.a);
  const d2 = b.b.clone().sub(b.a);
  const r = a.a.clone().sub(b.a);
  const len1 = d1.lengthSq();
  const len2 = d2.lengthSq();
  let s = 0;
  let t = 0;
  if (len1 < EPSILON && len2 < EPSILON) return [a.a.clone(), b.a.clone()];
  if (len1 < EPSILON) {
    t = clamp(d2.dot(r) / len2, 0, 1);
  } else {
    const axial1 = d1.dot(r);
    if (len2 < EPSILON) {
      s = clamp(-axial1 / len1, 0, 1);
    } else {
      const axial2 = d2.dot(r);
      const dot = d1.dot(d2);
      const denominator = len1 * len2 - dot * dot;
      if (denominator > EPSILON) s = clamp((dot * axial2 - axial1 * len2) / denominator, 0, 1);
      t = (dot * s + axial2) / len2;
      if (t < 0 || t > 1) {
        t = clamp(t, 0, 1);
        s = clamp((dot * t - axial1) / len1, 0, 1);
      }
    }
  }
  return [a.a.clone().addScaledVector(d1, s), b.a.clone().addScaledVector(d2, t)];
}

export function capsuleSeparation(a, b) {
  const [p, q] = closest(a, b);
  const d = p.distanceTo(q);
  const axis = d > EPSILON ? q.clone().sub(p).divideScalar(d) : UP;
  const surfaceA = p.addScaledVector(axis, a.radius);
  const surfaceB = q.addScaledVector(axis, -b.radius);
  return { gap: d - a.radius - b.radius, point: surfaceA.clone().lerp(surfaceB, 0.5).toArray(),
    surfaceA: surfaceA.toArray(), surfaceB: surfaceB.toArray() };
}

function selfPair(a, b) {
  const arm = (p) => /^(upperArm|forearm|hand)[LR]$/.test(p);
  const distal = (p) => /^(forearm|hand)[LR]$/.test(p);
  if (a === 'head') return arm(b);
  if (a === 'chest' || a === 'pelvis') return distal(b);
  if (b === 'head' || b === 'chest' || b === 'pelvis') return selfPair(b, a);
  if (arm(a) && arm(b)) return a.at(-1) !== b.at(-1) && (distal(a) || distal(b));
  if (distal(a) && /^(thigh|shin)[LR]$/.test(b)) return true;
  if (distal(b) && /^(thigh|shin)[LR]$/.test(a)) return true;
  const leg = (p) => /^(thigh|shin|foot)[LR]$/.test(p);
  return leg(a) && leg(b) && a.at(-1) !== b.at(-1);
}

function contactPair(a, b) {
  return [a.actor + ':' + a.part, b.actor + ':' + b.part].sort().join('|');
}

export function measureContact(actors, contact) {
  const bodyFor = (end) => {
    const part = end?.joint ?? end?.part;
    return actors.find((actor) => actor.role === end?.actor)?.colliders().find((shape) => shape.part === part);
  };
  const a = bodyFor(contact?.a);
  const b = bodyFor(contact?.b);
  return a && b ? capsuleSeparation(a, b) : null;
}

export function probeScene(actors, { contacts = [], floorY = 0, tolerance = 0.024 } = {}) {
  const issues = [];
  const all = actors.flatMap((actor) => actor.colliders());
  const byPart = new Map(all.map((shape) => [shape.actor + ':' + shape.part, shape]));
  const intended = new Map();

  for (const actor of actors) {
    issues.push(...actor.limitIssues);
    for (const side of SIDES) {
      const joint = 'foot' + side;
      const support = actor.supportPoints(joint);
      const low = support.reduce((best, point) => !best || point.y < best.y ? point : best, null);
      if (low && low.y < floorY - tolerance) {
        issues.push({ type: 'floor', severity: 'error', actors: [actor.role], joint, point: low.toArray(),
          depth: floorY - low.y, message: roleName(actor.role) + jointName(joint) + '低于地面' });
      }
    }
    for (const pin of actor.pinned) {
      if (pin.distance > 0.035) {
        issues.push({ type: 'pin', severity: 'warning', actors: [actor.role], joint: pin.id,
          point: pin.target.toArray(), distance: pin.distance,
          message: roleName(actor.role) + jointName(pin.id) + '未到达锁定点' });
      }
    }
  }

  for (const contact of contacts) {
    const shapeOf = (end) => byPart.get(end?.actor + ':' + (end?.joint ?? end?.part));
    const a = shapeOf(contact.a);
    const b = shapeOf(contact.b);
    if (!a || !b || a === b) {
      issues.push({ type: 'contact-target', severity: 'warning', message: '交接部位无法解析' });
      continue;
    }
    const { gap, point } = capsuleSeparation(a, b);
    const margin = Math.max(0, finite(contact.tolerance, 0.035));
    const minimum = Math.max(0, finite(contact.minimum, 0.025));
    const mode = contact.mode ?? 'touch';
    const name = roleName(a.actor) + jointName(a.part) + '与' + roleName(b.actor) + jointName(b.part);
    if (mode === 'touch') intended.set(contactPair(a, b), margin);
    const missed = mode === 'touch' ? gap > margin
      : mode === 'near' ? gap > margin || gap < minimum : gap < minimum;
    if (missed) {
      issues.push({ type: 'contact-gap', severity: 'warning', actors: [a.actor, b.actor],
        parts: [a.part, b.part], point, gap, message: name + (mode === 'touch' ? '尚未接上' : '间距超出设定') });
    }
  }

  for (let i = 0; i < all.length; i++) {
    for (let j = i + 1; j < all.length; j++) {
      const a = all[i];
      const b = all[j];
      const self = a.actor === b.actor;
      if (self && !selfPair(a.part, b.part)) continue;
      const margin = intended.get(contactPair(a, b)) ?? tolerance;
      const result = capsuleSeparation(a, b);
      if (result.gap >= -margin) continue;
      issues.push({ type: self ? 'self-overlap' : 'actor-overlap', severity: 'error',
        actors: self ? [a.actor] : [a.actor, b.actor], parts: [a.part, b.part],
        point: result.point, depth: -result.gap,
        message: roleName(a.actor) + jointName(a.part) + '与' +
          (self ? '自身' : roleName(b.actor)) + jointName(b.part) + '碰撞体重叠' });
    }
  }

  return issues.sort((a, b) => Number(b.severity === 'error') - Number(a.severity === 'error') ||
    (b.depth ?? 0) - (a.depth ?? 0));
}
