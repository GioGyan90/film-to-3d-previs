import { BufferAttribute, Color, Vector3 } from 'three';

const anterior = new Vector3(0, 0, 1);
const up = new Vector3(0, 1, 0);
const surfaces = /^(chest|pelvis|(?:upperArm|forearm|hand|thigh|shin)[LR])$/;
const colors = [0x9ff4d9, 0xffc575, 0x8bc4ff, 0xdfacf3, 0xe9ebfc, 0xa2d283].map(hex => {
  const values = new Color(hex).toArray().map(value => value.toFixed(5));
  return 'vec3(' + values.join(',') + ')';
});

function surfaceBasis(id, rest) {
  const part = rest[id];
  if (!part) return null;
  const isHand = id.startsWith('hand');
  const trunk = id === 'chest' || id === 'pelvis';
  const distal = new Vector3().fromArray(part.end).sub(new Vector3().fromArray(part.position)).normalize();
  if (distal.lengthSq() === 0) return null;
  const front = anterior.clone().addScaledVector(distal, -anterior.dot(distal)).normalize();
  // In both assets the fingers curl toward the rest mesh +Z palm face.
  const side = front.clone().cross(distal).normalize();
  const lr = id.endsWith('L') ? 1 : -1;
  let positiveSide;
  if (isHand) {
    const thumb = rest['thumb01' + id.slice(-1)];
    if (!thumb) return null;
    positiveSide = new Vector3().fromArray(thumb.position).sub(new Vector3().fromArray(part.position));
  } else if (trunk) {
    positiveSide = new Vector3(1, 0, 0);
  } else if (id.startsWith('upperArm') || id.startsWith('forearm')) {
    positiveSide = up.clone().negate();
  } else {
    positiveSide = new Vector3(-lr, 0, 0);
  }
  if (side.dot(positiveSide) < 0) side.negate();
  return { axes: [front, side, distal], type: isHand ? 1 : trunk ? 2 : 0 };
}

function attachCoordinates(mesh, basis) {
  const geometry = mesh.geometry;
  const { position, normal } = geometry.attributes;
  if (!position || !normal) return false;
  const coords = new Float32Array(position.count * 3);
  const vectors = new Float32Array(normal.count * 3);
  const kinds = new Float32Array(position.count).fill(basis.type);
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  const p = new Vector3(), n = new Vector3();
  // These GLBs store each part's vertices and rest landmarks in the same actor coordinates.
  for (let i = 0; i < position.count; i++) {
    p.fromBufferAttribute(position, i);
    n.fromBufferAttribute(normal, i);
    basis.axes.forEach((axis, j) => {
      const value = p.dot(axis);
      coords[i * 3 + j] = value;
      vectors[i * 3 + j] = n.dot(axis);
      min[j] = Math.min(min[j], value);
      max[j] = Math.max(max[j], value);
    });
  }
  for (let i = 0; i < coords.length; i++) {
    const j = i % 3;
    coords[i] = (coords[i] - min[j]) / Math.max(max[j] - min[j], 0.0001) * 2 - 1;
  }
  geometry.setAttribute('surfacePosition', new BufferAttribute(coords, 3));
  geometry.setAttribute('surfaceNormal', new BufferAttribute(vectors, 3));
  geometry.setAttribute('surfaceKind', new BufferAttribute(kinds, 1));
  return true;
}

function guideMaterial(original) {
  const material = original.clone();
  material.customProgramCacheKey = () => 'anatomical-surface-guide';
  material.onBeforeCompile = shader => {
    shader.vertexShader = shader.vertexShader.replace('#include <common>', `
#include <common>
attribute vec3 surfacePosition;
attribute vec3 surfaceNormal;
attribute float surfaceKind;
varying vec3 vSurfacePosition;
varying vec3 vSurfaceNormal;
varying float vSurfaceKind;`)
      .replace('#include <begin_vertex>', `
#include <begin_vertex>
vSurfacePosition = surfacePosition;
vSurfaceNormal = surfaceNormal;
vSurfaceKind = surfaceKind;`);
    shader.fragmentShader = shader.fragmentShader.replace('#include <common>', `
#include <common>
varying vec3 vSurfacePosition;
varying vec3 vSurfaceNormal;
varying float vSurfaceKind;
float surfaceInk(vec2 uv, bool doubleBar) {
  float above = 1.0 - smoothstep(0.27, 0.31, abs(uv.x));
  float bar = doubleBar ? abs(abs(uv.y) - 0.14) * 2.45 : abs(uv.y);
  return above * (1.0 - smoothstep(0.105, 0.145, bar));
}`)
      .replace('#include <color_fragment>', `
#include <color_fragment>
vec3 axis = normalize(vSurfaceNormal);
vec3 facing = abs(axis);
vec3 p = vSurfacePosition;
vec3 stickerColor;
vec2 stickerPosition;
bool reverseFace;
if (facing.x >= facing.y && facing.x >= facing.z) {
  reverseFace = axis.x < 0.0;
  stickerColor = reverseFace ? ${colors[1]} : ${colors[0]};
  stickerPosition = p.yz;
} else if (facing.y >= facing.z) {
  reverseFace = axis.y < 0.0;
  stickerColor = reverseFace ? ${colors[3]} : ${colors[2]};
  stickerPosition = p.xz;
} else {
  reverseFace = axis.z > 0.0;
  stickerColor = reverseFace ? ${colors[5]} : ${colors[4]};
  stickerPosition = p.xy;
}
float sticker = surfaceInk(stickerPosition, reverseFace);
if (vSurfaceKind > 0.5 && vSurfaceKind < 1.5) {
  // Keep the marking across the palm block while the fingers curl independently.
  stickerPosition.y = (p.z + 0.39) * 1.25;
  float palmInk = surfaceInk(stickerPosition, reverseFace);
  sticker = facing.z > facing.x && facing.z > facing.y ? 0.0 : palmInk;
}
if (vSurfaceKind > 1.5 && facing.z > facing.x && facing.z > facing.y) sticker = 0.0;
diffuseColor.rgb = mix(diffuseColor.rgb, stickerColor, sticker * 0.94);`);
  };
  return material;
}

export function makeSurfaceGuides() {
  const parts = [];
  const guides = new Map();
  let active = false;
  return {
    add(rig, map) {
      for (const [id, surface] of Object.entries(map?.surfaces ?? {})) {
        if (!surfaces.test(id)) continue;
        const mesh = rig.model.getObjectByName(surface.node);
        const basis = surfaceBasis(id, map.rest);
        if (!mesh?.isMesh || Array.isArray(mesh.material) || !basis || !attachCoordinates(mesh, basis)) continue;
        const normal = mesh.material;
        if (!guides.has(normal)) guides.set(normal, guideMaterial(normal));
        parts.push({ mesh, normal, guide: guides.get(normal) });
      }
    },
    show(visible) {
      if (visible === active) return;
      active = visible;
      for (const { mesh, normal, guide } of parts) mesh.material = visible ? guide : normal;
    },
  };
}

