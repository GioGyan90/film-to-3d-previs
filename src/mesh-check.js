import { Box3, Line3, Plane, Ray, Triangle, Vector3 } from 'three';

const EPSILON = 1e-6;
const EPSILON_SQUARED = EPSILON * EPSILON;
const ARM_PARTS = ['forearmL', 'forearmR', 'handL', 'handR'];
const UPPER_ARMS = ['upperArmL', 'upperArmR'];
const LEGS = ['thighL', 'thighR', 'shinL', 'shinR', 'footL', 'footR'];
const BODY_CHECKS = {
  head: [...ARM_PARTS, ...UPPER_ARMS],
  chest: [...ARM_PARTS, ...UPPER_ARMS, ...LEGS],
  pelvis: [...ARM_PARTS, ...UPPER_ARMS, ...LEGS],
  thighL: ARM_PARTS,
  thighR: ARM_PARTS,
};
const LABELS = {
  head: '头部', chest: '胸廓', pelvis: '骨盆',
  upperArmL: '左上臂', upperArmR: '右上臂', forearmL: '左前臂', forearmR: '右前臂',
  handL: '左手', handR: '右手', thighL: '左大腿', thighR: '右大腿',
  shinL: '左小腿', shinR: '右小腿', footL: '左脚', footR: '右脚',
};
const roleLabel = (role) => ({ red: '红方', blue: '蓝方' })[role] ?? role;
const label = (part) => LABELS[part] ?? part;
const RAY_DIRECTION = new Vector3(1, 0.317, 0.573).normalize();
const topology = new WeakMap();

// GLTF splits vertices at hard normals and UV seams. Weld their rest positions
// for topology only, while retaining each animated vertex for distance queries.
function closedShell(geometry, faces) {
  if (topology.has(geometry)) return topology.get(geometry);
  const position = geometry.getAttribute('position');
  const coded = new Map();
  const welded = Array.from({ length: position.count }, (_, index) => {
    const key = [position.getX(index), position.getY(index), position.getZ(index)]
      .map(value => Math.round(value / EPSILON)).join(':');
    if (!coded.has(key)) coded.set(key, coded.size);
    return coded.get(key);
  });
  const edges = new Map();
  for (const face of faces) {
    const ring = face.map(index => welded[index]);
    if (new Set(ring).size < 3) continue;
    for (let edge = 0; edge < 3; edge++) {
      const first = ring[edge], last = ring[(edge + 1) % 3];
      const key = first < last ? first + ':' + last : last + ':' + first;
      edges.set(key, (edges.get(key) ?? 0) + 1);
    }
  }
  const closed = edges.size > 0 && [...edges.values()].every(count => count === 2);
  topology.set(geometry, closed);
  return closed;
}

function tree(triangles) {
  const box = new Box3();
  for (const triangle of triangles) box.union(triangle.box);
  const size = box.getSize(new Vector3());
  const axis = size.x > size.y ? (size.x > size.z ? 'x' : 'z') : (size.y > size.z ? 'y' : 'z');
  if (triangles.length <= 8) return { box, triangles, span: size[axis] };
  triangles.sort((a, b) => a.center[axis] - b.center[axis]);
  const middle = Math.floor(triangles.length / 2);
  return { box, span: size[axis], children: [tree(triangles.slice(0, middle)), tree(triangles.slice(middle))] };
}

function separationSquared(a, b) {
  const x = Math.max(0, a.min.x - b.max.x, b.min.x - a.max.x);
  const y = Math.max(0, a.min.y - b.max.y, b.min.y - a.max.y);
  const z = Math.max(0, a.min.z - b.max.z, b.min.z - a.max.z);
  return x * x + y * y + z * z;
}

function searchPairs(a, b, limit, compare) {
  if (separationSquared(a.box, b.box) > limit() + EPSILON_SQUARED) return false;
  if (a.triangles && b.triangles) {
    for (const first of a.triangles) {
      for (const second of b.triangles) {
        if (separationSquared(first.box, second.box) <= limit() + EPSILON_SQUARED && compare(first, second)) return true;
      }
    }
    return false;
  }
  const pairs = a.children && (!b.children || a.span >= b.span)
    ? a.children.map(child => [child, b]) : b.children.map(child => [a, child]);
  pairs.sort(([p, q], [r, s]) => separationSquared(p.box, q.box) - separationSquared(r.box, s.box));
  return pairs.some(([first, second]) => searchPairs(first, second, limit, compare));
}

function trimPolygon(points, region) {
  const polygon = [];
  for (let i = 0; i < points.length; i++) {
    const current = points[i], next = points[(i + 1) % points.length];
    const start = region.distanceToPoint(current), end = region.distanceToPoint(next);
    if (start >= 0) polygon.push(current);
    if ((start >= 0) !== (end >= 0)) polygon.push(current.clone().lerp(next, start / (start - end)));
  }
  return polygon;
}

function surface(mesh, region) {
  const geometry = mesh?.geometry;
  const position = geometry?.getAttribute('position');
  if (!mesh?.isMesh || !position) return null;
  const indices = geometry.getIndex();
  const count = indices ? indices.count : position.count;
  const vertices = Array.from({ length: position.count }, (_, index) =>
    mesh.getVertexPosition(index, new Vector3()).applyMatrix4(mesh.matrixWorld));
  const indexAt = (index) => indices ? indices.getX(index) : index;
  const triangles = [];
  const faces = [];
  for (let i = 0; i + 2 < count; i += 3) {
    const face = [indexAt(i), indexAt(i + 1), indexAt(i + 2)];
    const points = face.map(index => vertices[index]);
    const polygon = region ? trimPolygon(points, region) : points;
    faces.push(face);
    for (let j = 1; j + 1 < polygon.length; j++) {
      const corners = [polygon[0], polygon[j], polygon[j + 1]];
      const triangle = new Triangle(...corners);
      if (triangle.getArea() < EPSILON_SQUARED) continue;
      const edges = corners.map((point, edge) => new Line3(point, corners[(edge + 1) % 3]));
      triangles.push({
        triangle, edges, points: corners, box: new Box3().setFromPoints(corners),
        center: triangle.getMidpoint(new Vector3()),
      });
    }
  }
  if (!triangles.length) return null;
  const samples = region ? [...new Set(triangles.flatMap(triangle => triangle.points))] : vertices;
  return { mesh,tree:tree(triangles),vertices:samples,closed:!region && closedShell(geometry,faces) };
}

function makeSceneReader(actors) {
  const indexed = new Map(actors.map(actor => [actor.role, actor]));
  const cache = new Map();
  for (const actor of actors) (actor.root ?? actor.model)?.updateMatrixWorld(true);
  return (role, part, omitAttachment = false) => {
    if (typeof role !== 'string' || typeof part !== 'string') return null;
    const key = role + ':' + part + (omitAttachment ? ':distal' : '');
    if (cache.has(key)) return cache.get(key);
    const stem = part.replace(/^upperArm/, 'upper_arm').replace(/([LR])$/, '_$1');
    const actor = indexed.get(role);
    const meshes = actor?.surfaceMeshes?.(part) ??
      [actor?.model?.getObjectByName((actor.modelVariant ?? role)+'_'+stem)];
    let region;
    if (omitAttachment) {
      const start = actor?.point?.(part);
      const endId = (part.startsWith('upperArm') ? 'forearm' : 'shin') + part.at(-1);
      const end = actor?.point?.(endId);
      if (!start || !end || start.distanceToSquared(end) < EPSILON_SQUARED) return null;
      const direction = end.clone().sub(start).normalize();
      const cut = start.lerp(end, part.startsWith('upperArm') ? .68 : .62);
      region = new Plane().setFromNormalAndCoplanarPoint(direction, cut);
    }
    const parts = meshes.map(mesh=>surface(mesh,region)).filter(Boolean);
    const result = parts.length ? parts : null;
    cache.set(key, result);
    return result;
  };
}

function triangleHit(edges, target, ray, hit, barycentric, boundary) {
  for (const edge of edges) {
    const length = edge.distance();
    if (length <= EPSILON) continue;
    ray.origin.copy(edge.start);
    edge.delta(ray.direction).divideScalar(length);
    if (!ray.intersectTriangle(target.a, target.b, target.c, false, hit)) continue;
    const fromStart = hit.distanceTo(edge.start);
    if (fromStart > length + EPSILON) continue;
    target.getBarycoord(hit, barycentric);
    if (fromStart > EPSILON && fromStart < length - EPSILON &&
      Math.min(barycentric.x, barycentric.y, barycentric.z) > EPSILON) return hit;
    if (boundary.length < 12 && !boundary.some(point => point.distanceToSquared(hit) <= EPSILON_SQUARED)) {
      boundary.push(hit.clone());
    }
  }
  return null;
}

// Ray hits on shared triangle boundaries are the same crossing. Ignore a
// point sitting on the boundary itself so touching faces don't report inside.
function pointInside(point, container) {
  if (!container.closed || !container.tree.box.containsPoint(point)) return false;
  const ray = new Ray(point, RAY_DIRECTION);
  const hit = new Vector3();
  const stack = [container.tree];
  const distances = [];
  while (stack.length) {
    const node = stack.pop();
    if (!ray.intersectsBox(node.box)) continue;
    if (node.children) {
      stack.push(...node.children);
      continue;
    }
    for (const { triangle } of node.triangles) {
      if (!ray.intersectTriangle(triangle.a, triangle.b, triangle.c, false, hit)) continue;
      const distance = hit.distanceTo(point);
      if (distance <= EPSILON) return false;
      if (!distances.some(value => Math.abs(value - distance) <= EPSILON)) distances.push(distance);
    }
  }
  return distances.length % 2 === 1;
}

// Some overlapping closed shells meet along triangle edges or share coplanar
// faces. Require an interior witness in both shells near that boundary, so an
// exact tangency stays a zero-gap contact.
function overlapWitness(boundary, a, b) {
  if (!a.closed || !b.closed) return null;
  const step = 24 * EPSILON;
  const probe = new Vector3();
  for (const point of boundary) {
    for (const x of [-step, 0, step]) {
      for (const y of [-step, 0, step]) {
        for (const z of [-step, 0, step]) {
          probe.set(point.x + x, point.y + y, point.z + z);
          if (pointInside(probe, a) && pointInside(probe, b)) return probe.clone();
        }
      }
    }
  }
  return null;
}

function crossing(a, b) {
  if (!a.tree.box.intersectsBox(b.tree.box)) return null;
  const ray = new Ray();
  const hit = new Vector3(), barycentric = new Vector3();
  const boundary = [];
  const crosses = searchPairs(a.tree, b.tree, () => 0, (first, second) =>
    triangleHit(first.edges, second.triangle, ray, hit, barycentric, boundary) !== null ||
    triangleHit(second.edges, first.triangle, ray, hit, barycentric, boundary) !== null);
  if (crosses) return hit.clone();
  return a.vertices.find(point => pointInside(point, b)) ??
    b.vertices.find(point => pointInside(point, a)) ?? overlapWitness(boundary, a, b);
}

function crossingParts(left,right) {
  for (const first of left) for (const second of right) {
    if (first.mesh===second.mesh) continue;
    const point = crossing(first,second);
    if (point) return point;
  }
  return null;
}

function surfaceDistance(a, b) {
  const intersect = crossing(a, b);
  if (intersect) return { gap: 0, point: intersect.toArray(), intersection: true };

  let best = Infinity;
  const point = new Vector3(), left = new Vector3(), right = new Vector3();
  const normal = new Vector3();
  const update = (distance, first, second) => {
    if (distance >= best) return;
    best = distance;
    point.copy(first).lerp(second, 0.5);
    normal.subVectors(second,first).normalize();
  };
  searchPairs(a.tree, b.tree, () => best, (first, second) => {
    for (const vertex of first.points) {
      second.triangle.closestPointToPoint(vertex, right);
      update(vertex.distanceToSquared(right), vertex, right);
    }
    for (const vertex of second.points) {
      first.triangle.closestPointToPoint(vertex, left);
      update(vertex.distanceToSquared(left), left, vertex);
    }
    for (const edgeA of first.edges) {
      for (const edgeB of second.edges) {
        const distance = edgeA.distanceSqToLine3(edgeB, left, right);
        update(distance, left, right);
      }
    }
    return best <= EPSILON_SQUARED;
  });
  return { gap: Math.sqrt(best), point: point.toArray(), normal: normal.toArray(), intersection: false };
}

const contactRole = endpoint => endpoint?.role ?? endpoint?.actor;
const contactPart = endpoint => endpoint?.joint ?? endpoint?.part;

function resolveContact(read, contact) {
  const left = read(contactRole(contact?.a), contactPart(contact?.a));
  const right = read(contactRole(contact?.b), contactPart(contact?.b));
  if (!left || !right || left===right) return null;
  let closest = null;
  for (const first of left) for (const second of right) {
    if (first.mesh===second.mesh) continue;
    const result = surfaceDistance(first,second);
    if (result.intersection) return result;
    if (!closest || result.gap<closest.gap) closest = result;
  }
  return closest;
}

export function measureMeshContact(actors, contact) {
  return resolveContact(makeSceneReader(actors), contact);
}

export function thighTorsoIntersections(actor, part) {
  const read = makeSceneReader([actor]);
  const thigh = read(actor.role, part, true);
  if (!thigh) return [];
  return ['chest', 'pelvis'].filter(body => {
    const surface = read(actor.role, body);
    return surface && crossingParts(surface, thigh);
  });
}

/** Precision checks on the evaluated geometry for a single presented pose. */
export function inspectMeshes(actors, contacts = []) {
  const read = makeSceneReader(actors);
  const issues = [];
  for (const { role } of actors) {
    for (const [body, parts] of Object.entries(BODY_CHECKS)) {
      const torso = read(role, body);
      if (!torso) continue;
      for (const part of parts) {
        // The seam at the shoulder or hip is an intended attachment.
        const joined = (body === 'chest' && part.startsWith('upperArm')) ||
          ((body === 'pelvis' || body === 'chest') && part.startsWith('thigh'));
        const limb = read(role, part, joined);
        const point = limb && crossingParts(torso,limb);
        if (!point) continue;
        issues.push({
          type: 'mesh-self-overlap', severity: 'error', actors: [role], parts: [part, body],
          point: point.toArray(), message: roleLabel(role) + label(part) + '穿入自身' + label(body),
        });
      }
    }
  }

  for (const contact of contacts) {
    const result = resolveContact(read, contact);
    if (!result) {
      issues.push({ type: 'mesh-unavailable', severity: 'warning', eventId: contact?.id, message: '该交接未找到可测量的网格' });
      continue;
    }
    const actors = [contactRole(contact.a), contactRole(contact.b)];
    const parts = [contactPart(contact.a), contactPart(contact.b)];
    const context = { actors, parts, point: result.point, gap: result.gap, eventId: contact.id };
    const mode = contact.kind ?? contact.mode ?? 'touch';
    const name = roleLabel(actors[0]) + label(parts[0]) + '与' + roleLabel(actors[1]) + label(parts[1]);
    const threshold = contact.threshold ?? contact.tolerance ?? 0.035;
    const minimum = contact.minimum ?? (mode === 'avoid' ? threshold : 0.006);
    if (result.intersection) {
      issues.push({ ...context, type: 'mesh-contact-overlap', severity: 'error', message: name + '的交接网格发生穿插' });
    } else if ((mode !== 'avoid' && result.gap > threshold) || (mode !== 'touch' && result.gap < minimum)) {
      issues.push({ ...context, type: 'mesh-contact-gap', severity: 'warning',
        message: name + '表面间距 ' + (result.gap * 100).toFixed(1) + ' cm，超出设定' });
    }
  }
  return issues;
}
