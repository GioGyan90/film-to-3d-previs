import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { ActorRig } from './rig.js';
import { LIMB_ALIGNMENT_CHAINS, readJointDirection } from './joint-alignment.js';
import { makeSurfaceGuides } from './surface-guides.js';
import { drawPoseVectors } from './pose-vectors.js';
import { makePoseGizmo } from './pose-gizmo.js';
import { makeGroundOverlay } from './ground-overlay.js';

export const VIEW_LABELS = {
  shot: '成片机位', front: '正面观察', side: '侧面观察', top: '俯视观察', orbit: '自由机位',
};
const floorY = 0;
const orbitHome = new THREE.Vector3(2.8, 1.77, 4.55);
const orbitTarget = new THREE.Vector3(0, .86, 0);

// Metres, right-handed, Y-up. Model-facing +Z is normalized by the asset adapter.
export function makeStage(container, onPick, poseControls) {
  const renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.65));
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.05;
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  renderer.domElement.setAttribute('aria-label', '红蓝人物三维预览');
  container.prepend(renderer.domElement);
  const drawGroundOverlay = makeGroundOverlay(container, floorY);

  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x74767a);
  const poseGizmo = poseControls && makePoseGizmo(container, renderer.domElement, scene, onPick, poseControls);
  const orbitCam = new THREE.PerspectiveCamera(33, 1, .035, 90);
  const shotCam = new THREE.PerspectiveCamera(34, 1, .035, 90);
  const observer = new THREE.OrthographicCamera(-1, 1, 1, -1, .025, 65);
  const orbit = new OrbitControls(orbitCam, renderer.domElement);
  orbit.enableDamping = true;
  orbit.dampingFactor = .19;
  orbit.minDistance = .7;
  orbit.maxDistance = 25;
  orbit.maxPolarAngle = Math.PI * .505;

  function resetOrbit() {
    orbitCam.position.copy(orbitHome);
    orbit.target.copy(orbitTarget);
    orbit.update();
  }
  resetOrbit();

  const floor = new THREE.Mesh(new THREE.PlaneGeometry(200, 200),
    new THREE.MeshStandardMaterial({ color: 0x7d7e81, roughness: .88 }));
  floor.name = '平地';
  floor.rotation.x = -Math.PI / 2;
  floor.position.y = floorY;
  floor.receiveShadow = true;
  scene.add(floor);

  const wall = new THREE.Mesh(new THREE.BoxGeometry(32, 7, .14),
    new THREE.MeshStandardMaterial({ color: 0x85878a, roughness: .92 }));
  wall.name = '灰墙';
  wall.position.set(0, 3.5, -4.5);
  wall.receiveShadow = true;
  scene.add(wall);

  const grid = new THREE.GridHelper(16, 32, 0x7b8791, 0x47535d);
  grid.position.y = .003;
  grid.material.transparent = true;
  grid.material.opacity = .27;
  grid.material.depthWrite = false;
  scene.add(grid);

  const hemi = new THREE.HemisphereLight(0xfffaf4, 0x797e88, 2.0);
  scene.add(hemi);
  const key = new THREE.DirectionalLight(0xfff2e5, 2.0);
  key.position.set(-3.2, 5.2, 3.7);
  key.castShadow = true;
  key.shadow.mapSize.set(2048, 2048);
  key.shadow.camera.left = -5;
  key.shadow.camera.right = 5;
  key.shadow.camera.top = 5;
  key.shadow.camera.bottom = -5;
  key.shadow.camera.near = .12;
  key.shadow.camera.far = 17;
  key.shadow.normalBias = .022;
  key.shadow.bias = -.00007;
  scene.add(key);
  const fill = new THREE.DirectionalLight(0xe4eeff, .67);
  fill.position.set(3.5, 3.8, -2.2);
  scene.add(fill);

  const actorByRole = {};
  let surfaceGuides = makeSurfaceGuides();
  let castRequest = 0;
  const models = [];
  const props = new THREE.Group();
  scene.add(props);
  const propInstances = [];
  const propRotation = new THREE.Quaternion();
  const propOffset = new THREE.Vector3();
  const boxGeo = new THREE.BoxGeometry(1, 1, 1);
  const cylinderGeo = new THREE.CylinderGeometry(.5, .5, 1, 32);
  const proxyMaterial = new THREE.MeshStandardMaterial({ color: 0x62666d, roughness: .85 });
  const selectedPoint = new THREE.Mesh(new THREE.SphereGeometry(.027, 12, 8),
    new THREE.MeshBasicMaterial({ color: 0x72ffdb, depthTest: false }));
  selectedPoint.renderOrder = 5;
  selectedPoint.visible = false;
  scene.add(selectedPoint);
  const studyTrace = new THREE.Line(new THREE.BufferGeometry(),
    new THREE.LineBasicMaterial({color:0xffd294,depthTest:false,depthWrite:false,transparent:true,opacity:.85}));
  studyTrace.renderOrder = 7;
  studyTrace.visible = false;
  scene.add(studyTrace);
  let studyPath;
  const studyAim = new THREE.Vector3();

  const vectors = container.querySelector('#pose-vectors');
  const vectorLegend = container.querySelector('#pose-vector-legend');
  const directionLegend = container.querySelector('#joint-direction-legend');
  const actualArrow = new THREE.ArrowHelper(new THREE.Vector3(1,0,0), new THREE.Vector3(), .22, 0x86efd7);
  const referenceArrow = new THREE.ArrowHelper(new THREE.Vector3(1,0,0), new THREE.Vector3(), .17, 0xffc575);
  for (const arrow of [actualArrow,referenceArrow]) {
    arrow.visible = false;
    for (const part of [arrow.line,arrow.cone]) {
      part.material.depthTest = false;
      part.material.depthWrite = false;
      part.renderOrder = 6;
    }
    scene.add(arrow);
  }
  function drawJointDirection(show, selected, joint) {
    const rig = show && actorByRole[selected];
    const chain = rig && LIMB_ALIGNMENT_CHAINS.find(chain => chain.middle === joint);
    const direction = chain && readJointDirection(rig,chain);
    const actual = direction && (direction.actualPole ?? direction.face);
    const expected = direction && (direction.toe ?? direction.expectedPole);
    const update = (arrow, axis, origin, length) => {
      arrow.visible = Boolean(axis && axis.lengthSq() > .001);
      if (!arrow.visible) return;
      arrow.position.copy(origin);
      arrow.setDirection(axis);
      arrow.setLength(length*rig.size, .037*rig.size, .025*rig.size);
    };
    update(actualArrow, actual, direction?.center, .23);
    update(referenceArrow, expected, direction?.toe ? direction.tip : direction?.center, .18);
    directionLegend.hidden = !actualArrow.visible;
    if (actualArrow.visible) {
      const actualText = direction.actualPole ? '实际弯向' : chain.kind === 'knee' ? '膝前侧' : '肘前侧';
      const compareText = direction.toe ? '脚尖' : '铰链方向';
      const actualLabel = directionLegend.querySelector('[data-direction=actual]');
      const compareLabel = directionLegend.querySelector('[data-direction=reference]');
      if (actualLabel.textContent !== actualText) actualLabel.textContent = actualText;
      if (compareLabel.textContent !== compareText) compareLabel.textContent = compareText;
      compareLabel.hidden = !referenceArrow.visible;
    }
  }

  const guides = container.querySelector('#joint-guides');
  let alignmentMarkers = [];
  function updateAlignmentMarkers(entries) {
    guides.replaceChildren();
    alignmentMarkers=[...entries].flatMap(([role,actor])=>LIMB_ALIGNMENT_CHAINS.map(chain=>{
    const element = document.createElement('button');
    const label = (actor.name ?? (role === 'blue' ? '蓝方' : '红方')) + chain.label;
    element.type = 'button';
    element.className = 'joint-guide';
    element.dataset.actor = role;
    element.dataset.kind = chain.kind;
    element.dataset.joint = chain.middle;
    element.title = label;
    element.setAttribute('aria-label', label);
    element.textContent = chain.label;
    element.addEventListener('click', () => onPick(role, chain.middle));
    guides.appendChild(element);
    return { role, joint: chain.middle, element };
    }));
  }
  function drawAlignment(show, mode, camera, selected, joint) {
    guides.hidden = !show;
    if (!show) return;
    const rectWidth = mode === 'shot' ? Math.min(width, height * camera.aspect) : width;
    const rectHeight = mode === 'shot' ? Math.min(height, width / camera.aspect) : height;
    for (const marker of alignmentMarkers) {
      const rig=actorByRole[marker.role];
      const point = rig?.root.visible ? rig.point(marker.joint) : null;
      const projected = point?.project(camera);
      const visible = projected && Math.max(Math.abs(projected.x), Math.abs(projected.y), Math.abs(projected.z)) <= 1;
      marker.element.hidden = !visible;
      if (!visible) continue;
      marker.element.style.left = (width + projected.x * rectWidth) * .5 + 'px';
      marker.element.style.top = (height - projected.y * rectHeight) * .5 + 'px';
      marker.element.setAttribute('aria-pressed', String(marker.role === selected && marker.joint === joint));
    }
  }

  let width = 1;
  let height = 1;
  const observerResize = new ResizeObserver(() => {
    const rect = container.getBoundingClientRect();
    width = Math.max(1, Math.round(rect.width));
    height = Math.max(1, Math.round(rect.height));
    orbitCam.aspect = width / height;
    orbitCam.updateProjectionMatrix();
    renderer.setSize(width, height, false);
  });
  observerResize.observe(container);

  let lastCamera = orbitCam;
  let activeMode = 'orbit';
  let press = null;
  const raycaster = new THREE.Raycaster();
  renderer.domElement.addEventListener('pointerdown', event => {
    if (event.isPrimary && event.button === 0) press = { id: event.pointerId, x: event.clientX, y: event.clientY };
  });
  renderer.domElement.addEventListener('pointercancel', event => {
    if (press?.id === event.pointerId) press = null;
  });
  renderer.domElement.addEventListener('pointerup', event => {
    if (press?.id !== event.pointerId) return;
    const distance = Math.hypot(event.clientX - press.x, event.clientY - press.y);
    press = null;
    if (distance > 5 || activeMode === 'shot') return;
    const rect = renderer.domElement.getBoundingClientRect();
    raycaster.setFromCamera(new THREE.Vector2(
      (event.clientX - rect.left) / rect.width * 2 - 1,
      1 - (event.clientY - rect.top) / rect.height * 2,
    ), lastCamera);
    const hit = raycaster.intersectObjects(models.filter(root => root.visible), true).find(result => result.object.userData.actor);
    if (hit) onPick(hit.object.userData.actor);
  });

  async function loadAssets(cast = []) {
    const request = ++castRequest;
    poseGizmo?.cancel();
    const resources = globalThis.STUDIO_ASSETS;
    if (!resources?.rig || !resources.blue || !resources.red) throw new Error('角色资源缺失');
    const loader = new GLTFLoader();
    const entries = new Map(['blue','red'].map(id => [id,{id,model:id}]));
    for (const actor of cast) entries.set(actor.id,actor);
    const guidesForCast = makeSurfaceGuides();
    const pairs = await Promise.all([...entries.values()].map(async ({id:role,model,color}) => {
      const buffer = Uint8Array.from(atob(resources[model]), char => char.charCodeAt(0));
      const gltf = await loader.parseAsync(buffer.buffer, '');
      const mapping = resources.rig[model] ?? resources.rig.roles?.[model] ?? resources.rig.actors?.[model];
      const rig = new ActorRig(role, gltf.scene, mapping);
      rig.modelVariant = model;
      rig.root.traverse(object => {
        if (object.isMesh) {
          // A close camera can crop the rest-pose bounds of a skinned part
          // while its current animation is visible.
          if (object.isSkinnedMesh) object.frustumCulled = false;
          if (color != null && object.material?.color) object.material.color.setHex(color);
          object.castShadow = true;
          object.receiveShadow = true;
          object.userData.actor = role;
        }
      });
      guidesForCast.add(rig, mapping);
      return [role, rig];
    }));
    const dispose = root => {
      root.traverse(object => {
        if (object.isMesh) {
          object.geometry?.dispose();
          for (const material of [].concat(object.material ?? [])) material.dispose();
        }
      });
    };
    if (request !== castRequest) {
      for (const [,rig] of pairs) dispose(rig.root);
      return actorByRole;
    }
    for (const model of models) { scene.remove(model); dispose(model); }
    models.length=0;
    for (const key of Object.keys(actorByRole)) delete actorByRole[key];
    surfaceGuides=guidesForCast;
    updateAlignmentMarkers(entries);
    for (const [role, rig] of pairs) {
      actorByRole[role] = rig;
      models.push(rig.root);
      scene.add(rig.root);
    }
    return actorByRole;
  }

  function applyProps(items) {
    for (const { mesh } of propInstances) if (mesh.material !== proxyMaterial) mesh.material.dispose();
    propInstances.length = 0;
    props.clear();
    for (const item of items) {
      const material = item.color == null ? proxyMaterial : proxyMaterial.clone();
      if (item.color != null) material.color.setHex(item.color);
      const proxy = new THREE.Mesh(item.type === 'cylinder' ? cylinderGeo : boxGeo, material);
      proxy.name = item.id;
      proxy.position.fromArray(item.position);
      proxy.scale.fromArray(item.size);
      proxy.castShadow = true;
      proxy.receiveShadow = true;
      const rotation = new THREE.Quaternion();
      const offset = new THREE.Vector3().fromArray(item.position);
      if (item.attachment) rotation.setFromEuler(new THREE.Euler(...item.attachment.rotation.map(THREE.MathUtils.degToRad)));
      propInstances.push({ mesh:proxy, item, rotation, offset });
      props.add(proxy);
    }
  }

  function updateProps(frame) {
    for (const { mesh, item, rotation, offset } of propInstances) {
      const link = item.attachment;
      const joint = link && actorByRole[link.role]?.nodes.get(link.joint);
      mesh.visible = frame >= (item.start ?? 1) && (!link || Boolean(joint));
      if (!mesh.visible || !joint) continue;
      joint.getWorldQuaternion(propRotation);
      joint.getWorldPosition(mesh.position).add(propOffset.copy(offset).applyQuaternion(propRotation));
      mesh.quaternion.copy(propRotation).multiply(rotation);
    }
  }

  function fixedCamera(mode, study) {
    const aspect = study?.aspect ?? width / height;
    const minHalfHeight = 1.26;
    const minHalfWidth = mode === 'side' ? 1.0 : 2.85;
    const halfHeight = study ? Math.max(study.halfHeight,study.halfHeight*.72/aspect)
      : Math.max(minHalfHeight, minHalfWidth / aspect);
    observer.left = -halfHeight * aspect;
    observer.right = halfHeight * aspect;
    observer.top = halfHeight;
    observer.bottom = -halfHeight;
    observer.up.set(0, 1, 0);
    if (mode === 'top') {
      observer.position.set(0, 8, 0);
      observer.up.set(0, 0, -1);
      studyAim.set(0,0,0);
    } else {
      observer.position.fromArray(mode === 'side' ? [7, 1.0, 0] : [0, 1.0, 7]);
      studyAim.set(0,1,0);
    }
    if (study?.center) {
      observer.position.sub(studyAim).add(study.center);
      studyAim.copy(study.center);
    }
    if (mode === 'reference' && study?.direction) {
      observer.position.copy(study.direction).setLength(8).add(studyAim);
    }
    observer.lookAt(studyAim);
    observer.updateProjectionMatrix();
    return observer;
  }

  function drawInFrame(aspect) {
    const frameWidth = Math.min(width, height * aspect);
    const frameHeight = Math.min(height, width / aspect);
    renderer.setViewport(0, 0, width, height);
    renderer.setScissorTest(false);
    renderer.setClearColor(0x141820, 1);
    renderer.clear();
    renderer.setViewport((width - frameWidth) / 2, (height - frameHeight) / 2, frameWidth, frameHeight);
    renderer.setScissor((width - frameWidth) / 2, (height - frameHeight) / 2, frameWidth, frameHeight);
    renderer.setScissorTest(true);
  }

  function draw({ mode, camera, openStage = false, frame = 1, selected, joint, gridOn, jointGuides = false, surfaceGuide = false, vectorView = false, aspect = 16/9, clean = false, poseEditing = false, study, groundReview }) {
    activeMode = mode;
    wall.visible = !openStage;
    if (study) for (const {mesh} of propInstances) mesh.visible = false;
    else updateProps(frame);
    studyTrace.visible = Boolean(study?.path?.length && !clean);
    if (studyTrace.visible && study.path !== studyPath) {
      studyPath = study.path;
      studyTrace.geometry.dispose();
      studyTrace.geometry = new THREE.BufferGeometry().setFromPoints(studyPath);
    }
    orbit.enabled = mode === 'orbit' && !clean && !poseGizmo?.dragging;
    const footReview = !clean && mode === 'top' ? groundReview : null;
    grid.visible = Boolean((gridOn || footReview) && !clean && mode !== 'shot');
    const selectedRig = actorByRole[selected];
    const posing = poseGizmo && poseEditing && !clean && !study;
    const point = !clean && !study && !posing && mode !== 'shot' ? selectedRig?.point(joint) : null;
    selectedPoint.visible = Boolean(point && !(jointGuides && LIMB_ALIGNMENT_CHAINS.some(chain => chain.middle === joint)));
    if (point) selectedPoint.position.copy(point);
    if (mode === 'shot') {
      shotCam.position.fromArray(camera.position);
      shotCam.fov = camera.fov;
      shotCam.aspect = aspect;
      shotCam.lookAt(...camera.target);
      shotCam.updateProjectionMatrix();
      lastCamera = shotCam;
      drawInFrame(aspect);
    } else {
      if (orbit.enabled) orbit.update();
      lastCamera = mode === 'orbit' ? orbitCam : fixedCamera(mode,study);
      if (mode === 'reference' && study?.aspect) drawInFrame(study.aspect);
      else {
        renderer.setScissorTest(false);
        renderer.setViewport(0, 0, width, height);
      }
    }
    surfaceGuides.show(surfaceGuide && !clean);
    drawJointDirection(jointGuides && !clean, selected, joint);
    const shownActors=Object.fromEntries(Object.entries(actorByRole).filter(([,rig]) => rig.root.visible));
    poseGizmo?.draw({
      rigs: posing ? Object.values(shownActors) : [],
      rig: posing ? shownActors[selected] : null,
      camera: lastCamera, frame, mode, width, height, joint,
      aspect: mode === 'shot' ? aspect : mode === 'reference' ? study?.aspect : undefined,
    });
    renderer.render(scene, lastCamera);
    drawPoseVectors(vectors, vectorLegend, vectorView && !clean, width, height, mode, lastCamera, shownActors, selected);
    drawAlignment(jointGuides && !clean && !posing, mode, lastCamera, selected, joint);
    drawGroundOverlay(footReview, width, height, lastCamera, shownActors);
    renderer.setScissorTest(false);
  }

  return {
    actorByRole, loadAssets, applyProps, draw, resetOrbit,
    canvas: renderer.domElement,
    cancelPoseDrag: () => poseGizmo?.cancel(),
    facingCamera(point, normal) {
      const towardCamera = lastCamera.isOrthographicCamera
        ? lastCamera.getWorldDirection(new THREE.Vector3()).negate()
        : lastCamera.position.clone().sub(point).normalize();
      return towardCamera.dot(normal);
    },
    orbitCamera: () => ({ position: orbitCam.position.toArray(), target: orbit.target.toArray(), fov: orbitCam.fov }),
  };
}
