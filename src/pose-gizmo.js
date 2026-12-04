import {
  BoxGeometry, Group, MathUtils, Mesh, MeshBasicMaterial, OctahedronGeometry,
  Plane, Raycaster, SphereGeometry, Vector2, Vector3,
} from 'three';
import { TORSO_CONTROLS, torsoPoint } from './rig.js';
import { proximalLimbPoint } from './pose-edit.js';

const handles = [
  ...TORSO_CONTROLS.map(({ id, label }) => [id, label, 'torso']),
  ['handL', '左腕', 'endpoint'], ['handR', '右腕', 'endpoint'],
  ['footL', '左脚踝', 'endpoint'], ['footR', '右脚踝', 'endpoint'],
  ['forearmL', '左肘', 'hinge'], ['forearmR', '右肘', 'hinge'],
  ['shinL', '左膝', 'hinge'], ['shinR', '右膝', 'hinge'],
  ['position', '移动人物', 'root'],
  ['upperArmL', '左大臂', 'segment'], ['upperArmR', '右大臂', 'segment'],
  ['thighL', '左大腿', 'segment'], ['thighR', '右大腿', 'segment'],
];
const labelOffsets = [
  [0,-24], [0,24], [-53,0], [53,0],
  [-48,-24], [48,-24], [-48,24], [48,24], [0,-48], [0,48],
  [-75,0], [75,0], [-60,-46], [60,-46], [-60,46], [60,46],
];
const colors = { endpoint: 0x8cffdf, hinge: 0xffc98b, root: 0xbec5ff, torso: 0xa2dcff, segment: 0xffb5cc };
const isSelected = (handle, joint) => handle === joint;
function jointPoint(rig, joint, kind) {
  if (kind === 'root') return rig.root.getWorldPosition(new Vector3());
  if (kind === 'torso') return torsoPoint(rig, joint) ?? rig.point(joint);
  if (kind === 'segment') return proximalLimbPoint(rig, joint);
  return rig.point(joint);
}

function dockLabel(row, width, height, taken, marks, offset) {
  const half = row.control.labelWidth / 2;
  const position = ([dx, dy]) => ({
    x: Math.max(half, Math.min(width-half, row.x+dx)),
    y: Math.max(10, Math.min(height-10, row.y+dy)), half,
  });
  if (offset) return position(offset);
  const candidates = labelOffsets.map(position);
  const free = candidates.filter(candidate => taken.every(other =>
    Math.abs(other.x-candidate.x) >= other.half+half || Math.abs(other.y-candidate.y) >= 21,
  ));
  return free.find(candidate => marks.every(mark =>
    Math.abs(mark.x-candidate.x) >= half+9 || Math.abs(mark.y-candidate.y) >= 16,
  )) ?? free[0] ?? candidates[0];
}

function viewport(canvas, scaleX, scaleY) {
  const bounds = canvas.getBoundingClientRect();
  const width = bounds.width * scaleX;
  const height = bounds.height * scaleY;
  return { left: bounds.left+(bounds.width-width)/2, top: bounds.top+(bounds.height-height)/2, width, height };
}

export function makePoseGizmo(container, canvas, scene, onPick, callbacks) {
  const layer = document.createElement('div');
  layer.className = 'pose-drag-layer';
  layer.hidden = true;
  layer.setAttribute('role', 'group');
  layer.setAttribute('aria-label', '三维姿态控制');
  container.append(layer);

  const markers = new Group();
  markers.visible = false;
  scene.add(markers);
  const geometries = {
    endpoint: new SphereGeometry(1, 12, 8),
    hinge: new BoxGeometry(1.45, 1.45, 1.45),
    root: new OctahedronGeometry(1.3),
    torso: new OctahedronGeometry(1),
    segment: new OctahedronGeometry(1.12),
  };
  const makeMaterial = (color, opacity) => new MeshBasicMaterial({
    color, opacity, transparent: opacity < 1, depthTest: false, depthWrite: false, toneMapped: false,
  });
  const materials = Object.fromEntries(Object.entries(colors).map(([kind, color]) =>
    [kind, { active: makeMaterial(color, .95), standby: makeMaterial(color, .48) }]));
  const hoverMaterial = makeMaterial(0xffffff, 1);
  const markerByRig = new Map();
  const raycaster = new Raycaster();
  const screen = new Vector2();
  const hit = new Vector3();
  const originalCursor = canvas.style.cursor;
  let state;
  let drag;
  let hovered;

  function selectedRig() {
    const role = callbacks.selectedRole();
    return state?.rigs.find(rig => rig.role === role);
  }

  function setHover(mark) {
    if (hovered === mark) return;
    hovered = mark;
    canvas.style.cursor = drag && !drag.selectOnly ? 'grabbing' : mark?.kind === 'torso' ? 'pointer' : mark ? 'grab' : originalCursor;
  }

  function intersect(event, current) {
    let { clientX, clientY } = event;
    if (event.shiftKey) {
      if (Math.abs(clientX-current.x) >= Math.abs(clientY-current.y)) clientY = current.y;
      else clientX = current.x;
    }
    const { left, top, width, height } = current.rect;
    screen.set((clientX-left)*2/width-1, 1-(clientY-top)*2/height);
    raycaster.setFromCamera(screen, current.camera);
    return raycaster.ray.intersectPlane(current.plane, hit);
  }

  function finish(cancelled) {
    if (!drag) return;
    const current = drag;
    drag = undefined;
    current.capture.classList.remove('dragging');
    if (current.capture.hasPointerCapture(current.id)) current.capture.releasePointerCapture(current.id);
    setHover(undefined);
    canvas.style.cursor = originalCursor;
    if (current.started) callbacks.end({ cancelled });
  }

  function takeEvent(event) {
    event.preventDefault();
    event.stopImmediatePropagation();
  }

  function pointerDown(event, capture, rig, joint, kind, labelOffset) {
    if (event.button !== 0 || !event.isPrimary || drag || !state || !rig?.root.visible) return;
    const point = jointPoint(rig, joint, kind);
    if (!point) return;
    const { frame, mode, camera, scaleX, scaleY, width, height } = state;
    const rect = viewport(canvas, scaleX, scaleY);
    if (rect.width <= 0 || rect.height <= 0) return;
    const current = {
      id: event.pointerId, capture, joint, rig, frame, mode, width, height,
      x: event.clientX, y: event.clientY, labelOffset,
      selectOnly: kind === 'torso', started: false,
    };
    if (!current.selectOnly) {
      current.camera = camera.clone();
      current.rect = rect;
      current.plane = new Plane().setFromNormalAndCoplanarPoint(camera.getWorldDirection(new Vector3()), point);
      current.camera.updateMatrixWorld(true);
      const intersection = intersect(event, current);
      if (!intersection) return;
      current.offset = point.sub(intersection);
    }
    try {
      capture.setPointerCapture(current.id);
    } catch {
      return;
    }
    drag = current;
    takeEvent(event);
    if (!current.selectOnly) {
      capture.classList.add('dragging');
      canvas.style.cursor = 'grabbing';
    }
  }

  function updateDrag(event, current) {
    const distance = Math.hypot(event.clientX-current.x, event.clientY-current.y);
    if (current.selectOnly) {
      if (distance > 6) current.moved = true;
      return;
    }
    if (!current.started) {
      if (distance <= 3) return;
      if (callbacks.start(current.rig.role, current.joint) === false) {
        finish(true);
        return;
      }
      if (drag !== current) return;
      current.started = true;
    }
    const point = intersect(event, current);
    if (point) callbacks.update(point.clone().add(current.offset));
  }

  function pointerMove(event) {
    if (drag?.id !== event.pointerId) return;
    takeEvent(event);
    updateDrag(event, drag);
  }

  function pointerUp(event) {
    if (drag?.id !== event.pointerId) return;
    takeEvent(event);
    const current = drag;
    updateDrag(event, current);
    if (drag !== current) return;
    finish(false);
    if (!current.started && !current.moved) onPick(current.rig.role, current.joint);
  }

  function cancelPointer(event) {
    if (drag?.id === event.pointerId) finish(true);
  }

  function attach(capture) {
    capture.addEventListener('pointermove', pointerMove, true);
    capture.addEventListener('pointerup', pointerUp, true);
    capture.addEventListener('pointercancel', cancelPointer, true);
    capture.addEventListener('lostpointercapture', cancelPointer);
  }

  const controls = handles.map(([joint, label, kind]) => {
    const button = document.createElement('button');
    const leader = document.createElement('span');
    leader.className = 'pose-drag-leader';
    leader.setAttribute('aria-hidden', 'true');
    leader.hidden = true;
    const control = { joint, button, leader, labelWidth: label.length*11+13, offset: [0,0] };
    button.type = 'button';
    button.className = 'pose-drag-handle';
    button.dataset.poseJoint = joint;
    button.dataset.kind = kind;
    button.textContent = label;
    const titles = {
      torso: '选择'+label+'控制', hinge: '调整'+label+'弯曲平面', root: label,
      endpoint: '移动'+label+'位置', segment: '拖动'+label,
    };
    const title = titles[kind];
    button.title = title;
    button.setAttribute('aria-label', title);
    button.addEventListener('pointerdown', event => pointerDown(event, button, selectedRig(), joint, kind, control.offset));
    button.addEventListener('click', event => {
      const rig = selectedRig();
      if (event.detail === 0 && rig && jointPoint(rig, joint, kind)) onPick(rig.role, joint);
    });
    attach(button);
    layer.append(leader, button);
    return control;
  });

  function pick(event) {
    if (!state) return;
    const rect = viewport(canvas, state.scaleX, state.scaleY);
    const x = event.clientX-rect.left;
    const y = event.clientY-rect.top;
    if (x < 0 || x > rect.width || y < 0 || y > rect.height || !rect.width || !rect.height) return;
    const pickRadius = event.pointerType === 'touch' ? 16 : 10;
    let nearest;
    let nearestDistance = Infinity;
    for (const mark of state.marks) {
      const distance = Math.hypot((mark.point.x+1)*rect.width/2-x, (1-mark.point.y)*rect.height/2-y);
      if (distance > pickRadius) continue;
      if (distance < nearestDistance-1 || Math.abs(distance-nearestDistance) <= 1 && mark.point.z < nearest.point.z) {
        nearest = mark;
        nearestDistance = distance;
      }
    }
    return nearest;
  }

  canvas.addEventListener('pointerdown', event => {
    const mark = pick(event);
    if (mark) pointerDown(event, canvas, mark.rig, mark.joint, mark.kind);
  }, true);
  attach(canvas);
  canvas.addEventListener('pointermove', event => {
    if (!drag) setHover(event.buttons ? undefined : pick(event));
  });
  canvas.addEventListener('pointerleave', () => {
    if (!drag) setHover(undefined);
  });
  canvas.addEventListener('wheel', event => {
    if (drag) takeEvent(event);
  }, { capture: true, passive: false });
  window.addEventListener('blur', () => finish(true));
  window.addEventListener('keydown', event => {
    if (!drag || event.key !== 'Escape') return;
    takeEvent(event);
    finish(true);
  }, true);

  function syncMarkers(rigs) {
    for (const [rig, items] of markerByRig) {
      if (rigs.includes(rig)) continue;
      markers.remove(...items.map(item => item.mesh));
      markerByRig.delete(rig);
    }
    for (const rig of rigs) {
      if (markerByRig.has(rig)) continue;
      markerByRig.set(rig, handles.map(([joint,,kind]) => {
        const mesh = new Mesh(geometries[kind], materials[kind].standby);
        mesh.renderOrder = 8;
        markers.add(mesh);
        return { rig, joint, kind, mesh, point: new Vector3() };
      }));
    }
  }

  function draw({ rigs, rig, camera, frame, mode, width, height, joint, aspect }) {
    if (drag && (!rigs.includes(drag.rig) || drag.frame !== frame || drag.mode !== mode
      || drag.width !== width || drag.height !== height)) finish(true);
    markers.visible = rigs.length > 0;
    layer.hidden = !rig;
    if (!rigs.length) {
      state = undefined;
      setHover(undefined);
      return;
    }

    syncMarkers(rigs);
    const rectWidth = aspect ? Math.min(width, height*aspect) : width;
    const rectHeight = aspect ? Math.min(height, width/aspect) : height;
    const marks = [];
    state = { rigs, camera, frame, mode, width, height, scaleX: rectWidth/width, scaleY: rectHeight/height, marks };
    camera.updateMatrixWorld(true);
    const rows = [];
    for (const [actor, items] of markerByRig) {
      for (const mark of items) {
        if (mark.kind === 'segment' && actor !== rig) {
          mark.mesh.visible = false;
          continue;
        }
        const position = jointPoint(actor, mark.joint, mark.kind);
        mark.mesh.visible = Boolean(position && Math.max(...mark.point.copy(position).project(camera).toArray().map(Math.abs)) <= 1);
        if (!mark.mesh.visible) continue;
        marks.push(mark);
        const selected = actor === rig;
        const active = mark === hovered || actor === drag?.rig && mark.joint === drag.joint ||
          selected && isSelected(mark.joint, joint);
        const metresPerPixel = camera.isOrthographicCamera
          ? (camera.top-camera.bottom)/camera.zoom/rectHeight
          : -position.clone().applyMatrix4(camera.matrixWorldInverse).z
            * 2*Math.tan(MathUtils.degToRad(camera.getEffectiveFOV())/2)/rectHeight;
        mark.mesh.position.copy(position);
        mark.mesh.scale.setScalar(metresPerPixel*(active ? 6.5 : selected ? 5 : 3.5));
        mark.mesh.material = active ? hoverMaterial : materials[mark.kind][selected ? 'active' : 'standby'];
        mark.mesh.renderOrder = active ? 10 : selected ? 9 : 8;
      }
    }
    if (hovered && !marks.includes(hovered)) setHover(undefined);

    const mainMarks = markerByRig.get(rig) ?? [];
    for (let index = 0; index < controls.length; index++) {
      const control = controls[index];
      const mark = mainMarks[index];
      const moving = drag?.capture === control.button;
      control.button.hidden = !mark?.mesh.visible && !moving;
      if (!mark?.mesh.visible) {
        control.leader.hidden = true;
        continue;
      }
      control.button.setAttribute('aria-pressed', String(isSelected(control.joint, joint)));
      rows.push({ control, moving, x:(width+mark.point.x*rectWidth)*.5, y:(height-mark.point.y*rectHeight)*.5 });
    }
    const priority = row => row.moving ? 2 : isSelected(row.control.joint, joint) ? 1 : 0;
    rows.sort((a,b) => priority(b) - priority(a));
    const taken = [];
    const targetPixels = marks.map(mark => ({ x:(width+mark.point.x*rectWidth)*.5, y:(height-mark.point.y*rectHeight)*.5 }));
    for (const row of rows) {
      const { control } = row;
      const placed = dockLabel(row, width, height, taken, targetPixels, row.moving ? drag.labelOffset : null);
      taken.push(placed);
      const [dx,dy] = control.offset = [placed.x-row.x,placed.y-row.y];
      control.button.style.left = placed.x+'px';
      control.button.style.top = placed.y+'px';
      const leaderLength = Math.hypot(dx,dy);
      control.leader.hidden = leaderLength < 5;
      if (control.leader.hidden) continue;
      control.leader.style.left = row.x+'px';
      control.leader.style.top = row.y+'px';
      control.leader.style.width = leaderLength+'px';
      control.leader.style.transform = 'rotate('+Math.atan2(dy,dx)+'rad)';
    }
  }

  return { draw, cancel: () => finish(true), get dragging() { return Boolean(drag); } };
}
