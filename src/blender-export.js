import * as THREE from 'three';
import { GLTFExporter } from 'three/addons/exporters/GLTFExporter.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { clone } from 'three/addons/utils/SkeletonUtils.js';
import { ActorRig } from './rig.js';
import { actorVisible, projectRoles, sampleCamera, samplePose, validateProject } from './timeline.js';

const GLB_MIME = 'model/gltf-binary';
const HIDDEN_SCALE = 0.000001;
const DEG = Math.PI / 180;

function makeRoom(scene, openStage) {
  const floor = new THREE.Mesh(new THREE.PlaneGeometry(200, 200),
    new THREE.MeshStandardMaterial({ color: 0x7d7e81, roughness: .88, side: THREE.DoubleSide }));
  floor.name = '平地';
  floor.rotation.x = -Math.PI / 2;
  scene.add(floor);
  if (!openStage) {
    const wall = new THREE.Mesh(new THREE.BoxGeometry(32, 7, .14),
      new THREE.MeshStandardMaterial({ color: 0x85878a, roughness: .92 }));
    wall.name = '灰墙';
    wall.position.set(0, 3.5, -4.5);
    scene.add(wall);
  }
  for (const [name, color, intensity, position] of [
    ['主光', 0xfff2e5, 2, [-3.2, 5.2, 3.7]],
    ['补光', 0xe4eeff, .67, [3.5, 3.8, -2.2]],
  ]) {
    const lamp = new THREE.DirectionalLight(color, intensity);
    lamp.name = name;
    lamp.position.fromArray(position);
    lamp.target.position.set(0, 0, -1);
    lamp.add(lamp.target);
    scene.add(lamp);
    lamp.lookAt(0, 0, 0);
  }
}

async function loadRigModels(assets) {
  if (!assets?.rig || !assets.blue || !assets.red) throw new Error('角色资源缺失');
  const loader = new GLTFLoader();
  return Object.fromEntries(await Promise.all(['blue', 'red'].map(async model => {
    const data = Uint8Array.from(atob(assets[model]), char => char.charCodeAt(0));
    const asset = await loader.parseAsync(data.buffer, '');
    return [model, asset.scene];
  })));
}

function makeActors(scene, project, templates, rigMap) {
  const cast = new Map((project.cast ?? []).map(actor => [actor.id, actor]));
  return new Map(projectRoles(project).map(role => {
    const spec = cast.get(role);
    const model = spec?.model ?? role;
    const mapping = rigMap[model] ?? rigMap.roles?.[model] ?? rigMap.actors?.[model];
    const rig = new ActorRig(role, clone(templates[model]), mapping);
    if (spec?.color != null) {
      const tint = material => {
        const copy = material.clone();
        copy.color?.setHex(spec.color);
        return copy;
      };
      rig.root.traverse(node => {
        if (node.isMesh) node.material = Array.isArray(node.material) ? node.material.map(tint) : tint(node.material);
      });
    }
    const container = new THREE.Group();
    container.name = spec?.name ?? (role === 'blue' ? '蓝方' : '红方');
    container.userData.studioActorId = role;
    container.add(rig.root);
    scene.add(container);
    return [role, { rig, container }];
  }));
}

function makeProps(scene, project, actors) {
  const box = new THREE.BoxGeometry(1, 1, 1);
  const cylinder = new THREE.CylinderGeometry(.5, .5, 1, 32);
  return project.props.map(spec => {
    const container = new THREE.Group();
    container.name = spec.id;
    container.userData.studioPropId = spec.id;
    const object = new THREE.Mesh(spec.type === 'cylinder' ? cylinder : box,
      new THREE.MeshStandardMaterial({ color: spec.color ?? 0x62666d, roughness: .85 }));
    object.name = `${spec.id} Mesh`;
    const offset = new THREE.Vector3().fromArray(spec.position);
    object.position.copy(offset);
    object.scale.fromArray(spec.size);
    const joint = spec.attachment && actors.get(spec.attachment.role)?.rig.nodes.get(spec.attachment.joint);
    const rotation = new THREE.Quaternion().setFromEuler(new THREE.Euler(...(spec.attachment?.rotation ?? [0, 0, 0]).map(angle => angle * DEG)));
    container.add(object);
    scene.add(container);
    return { spec, container, object, joint, offset, rotation };
  });
}

function aimCamera(object, pose) {
  object.position.fromArray(pose.position);
  object.fov = pose.fov;
  object.lookAt(...pose.target);
  object.updateProjectionMatrix();
}

function makeCameras(scene, project, aspect) {
  return project.cameras.map(({ id, name }) => {
    const object = new THREE.PerspectiveCamera(34, aspect, .035, 90);
    object.name = name;
    object.userData.studioCameraId = id;
    scene.add(object);
    const initial = sampleCamera(project, 1, id);
    aimCamera(object, initial);
    return { object, id, name, initial, fov: [] };
  });
}

function captureChannel(node, path, count) {
  const value = node[path];
  const weights = path === 'morphTargetInfluences';
  const rest = weights ? value.slice() : value.clone();
  const size = weights ? rest.length : path === 'quaternion' ? 4 : 3;
  return { node, path, rest, size, samples: new Float32Array(count * size) };
}

function capture(channel, index) {
  const { node, path, size, samples } = channel;
  const value = node[path];
  const offset = index * size;
  if (path === 'morphTargetInfluences') samples.set(value, offset);
  else value.toArray(samples, offset);
  if (index > 0 && path === 'quaternion') {
    let dot = 0;
    for (let axis = 0; axis < 4; axis++) dot += samples[offset + axis] * samples[offset - 4 + axis];
    if (dot < 0) for (let axis = 0; axis < 4; axis++) samples[offset + axis] *= -1;
  }
}

function asTrack({ node, path, size, samples, rest }, time) {
  let Track;
  if (path === 'morphTargetInfluences') {
    rest.forEach((value, index) => { node.morphTargetInfluences[index] = value; });
    Track = THREE.NumberKeyframeTrack;
  } else {
    node[path].copy(rest);
    Track = path === 'quaternion' ? THREE.QuaternionKeyframeTrack : THREE.VectorKeyframeTrack;
  }
  const name = `${node.uuid}.${path}`;
  if (time.length > 1 && samples.every((sample, index) => Math.abs(sample - samples[index % size]) < 0.000001)) {
    const first = samples.slice(0, size);
    return new Track(name, [time[0], time.at(-1)], [...first, ...first]);
  }
  return new Track(name, time, samples);
}

function visibilityTrack(container, project, visible) {
  const frames = [];
  const values = [];
  let previous;
  for (let frame = 1; frame <= project.frameCount; frame++) {
    const active = visible(frame);
    if (previous === active) continue;
    frames.push((frame - 1) / project.fps);
    const scale = active ? 1 : HIDDEN_SCALE;
    values.push(scale, scale, scale);
    previous = active;
  }
  if (values.length === 3 && previous) return null;
  // glTF has no object-visibility channel. A positive scale keeps skinning invertible.
  return new THREE.VectorKeyframeTrack(`${container.uuid}.scale`, frames, values, THREE.InterpolateDiscrete);
}

/** Export the workbench's evaluated scene as a self-contained, animatable GLB. */
export async function exportBlenderProject(source, {
  assets = globalThis.STUDIO_ASSETS, width = 1920, height = 1080, onProgress = () => {},
} = {}) {
  const project = validateProject(source);
  if (![width, height].every(value => Number.isInteger(value) && value > 0)) throw new Error('画面尺寸无效');
  const scene = new THREE.Scene();
  scene.name = project.title;
  makeRoom(scene, project.openStage);
  const models = await loadRigModels(assets);
  const actors = makeActors(scene, project, models, assets.rig);
  const props = makeProps(scene, project, actors);
  const cameras = makeCameras(scene, project, width / height);

  const count = project.frameCount;
  const time = Float32Array.from({ length: count }, (_, index) => index / project.fps);
  const channels = [];
  const addMotion = node => channels.push(captureChannel(node, 'position', count), captureChannel(node, 'quaternion', count));
  for (const [role, { rig }] of actors) {
    addMotion(rig.root);
    const bones = new Set([...rig.nodes.values(), ...Array.from(rig.fingers.values()).flat().map(({ node }) => node)]);
    for (const node of bones) channels.push(captureChannel(node, 'quaternion', count));
    if (project.actors[role].some(({ pose }) => pose.hipShape)) {
      for (const node of rig.hipPositionNodes ?? []) channels.push(captureChannel(node, 'position', count));
      const mesh = rig.hipWidthMesh;
      if (mesh?.morphTargetInfluences?.length) channels.push(captureChannel(mesh, 'morphTargetInfluences', count));
    }
  }
  for (const { object, joint } of props) if (joint) addMotion(object);
  for (const { object } of cameras) addMotion(object);

  const worldQuat = new THREE.Quaternion();
  const worldOffset = new THREE.Vector3();
  for (let frame = 1; frame <= count; frame++) {
    for (const [role, { rig }] of actors) rig.apply(samplePose(project, role, frame));
    for (const { object, joint, offset, rotation } of props) {
      if (!joint) continue;
      joint.getWorldQuaternion(worldQuat);
      joint.getWorldPosition(object.position).add(worldOffset.copy(offset).applyQuaternion(worldQuat));
      object.quaternion.copy(worldQuat).multiply(rotation);
    }
    for (const camera of cameras) {
      const view = sampleCamera(project, frame, camera.id);
      aimCamera(camera.object, view);
      camera.fov.push(view.fov);
    }
    for (const channel of channels) capture(channel, frame - 1);
    if (frame % 64 === 0 || frame === count) {
      onProgress(frame, count);
      await new Promise(resolve => setTimeout(resolve, 0));
    }
  }

  const tracks = channels.map(channel => asTrack(channel, time));
  for (const [role, { container }] of actors) {
    const track = visibilityTrack(container, project, frame => actorVisible(project, role, frame));
    if (track) tracks.push(track);
  }
  for (const { container, spec, joint } of props) {
    const track = visibilityTrack(container, project, frame => frame >= (spec.start ?? 1) && (!spec.attachment || Boolean(joint)));
    if (track) tracks.push(track);
  }
  for (const camera of cameras) aimCamera(camera.object, camera.initial);
  scene.userData.studioBlender = {
    version: 1,
    title: project.title,
    fps: project.fps,
    frameCount: count,
    resolution: [width, height],
    cuts: project.cameraCuts,
    cameras: cameras.map(({ id, name, fov }) => ({ id, name, fov: fov.every(value => value === fov[0]) ? [fov[0]] : fov })),
  };
  scene.updateMatrixWorld(true);
  const clip = new THREE.AnimationClip(project.title, -1, tracks);
  const buffer = await new GLTFExporter().parseAsync(scene, { binary: true, animations: [clip], onlyVisible: false });
  return new Blob([buffer], { type: GLB_MIME });
}
