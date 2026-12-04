import { EVIDENCE_VALUES } from './reference-evidence-types.js';
import { cleanAlignmentGuide, sameAlignmentSource, sameLockedActor } from './pose-alignment-guide.js';
import { HIP_WIDTH_LIMITS } from './rig.js';

const ROLES = ['blue', 'red'];
const ORIGIN = [0, 0, 0];
const MAX_FRAMES = 24000;
const PROJECT_VERSION = 1;

function text(value, field) {
  if (typeof value !== 'string' || !value.trim()) throw new Error(field + '不能为空');
  return value.trim();
}

function number(value, field, min = -Infinity, max = Infinity) {
  if (!Number.isFinite(value) || value < min || value > max) {
    throw new Error(field + '超出有效范围');
  }
  return value;
}

function integer(value, field, min, max) {
  if (!Number.isInteger(value)) throw new Error(field + '必须是整数');
  return number(value, field, min, max);
}

function vector(value, field, min = -Infinity, max = Infinity) {
  if (!Array.isArray(value) || value.length !== 3) throw new Error(field + '需要三个数值');
  return value.map(component => number(component, field, min, max));
}

function object(value, field) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(field + '格式错误');
  }
  return value;
}

function list(value, field) {
  if (!Array.isArray(value)) throw new Error(field + '格式错误');
  return value;
}

function actorRole(role, project) {
  if (!ROLES.includes(role) && !project?.cast?.some(actor => actor.id === role)) throw new Error('角色无效');
  return role;
}

export function projectRoles(project) {
  return [...ROLES,...(project.cast ?? []).filter(actor => !ROLES.includes(actor.id)).map(actor => actor.id)];
}

export function actorVisible(project,role,frame) {
  const ranges = project.cast?.find(actor => actor.id === role)?.active;
  return !ranges || ranges.some(range => frame >= range.start && frame < range.end + 1);
}

function frameNumber(project, frame) {
  return integer(frame, '帧号', 1, project.frameCount);
}

function modeValue(mode) {
  if (mode !== 'linear' && mode !== 'hold') throw new Error('插值方式无效');
  return mode;
}

export function neutralPose(role) {
  return {
    position: [role === 'blue' ? -0.85 : 0.85, 0, 0],
    yaw: role === 'blue' ? 90 : -90,
    joints: { upperArmL: [-8, 0, -59], upperArmR: [-8, 0, 59] },
    fists: { L: 0, R: 0 },
  };
}

function poseValue(value) {
  object(value, '姿态');
  const joints = Object.entries(object(value.joints ?? {}, '关节')).map(([key, angles]) => {
    const name = text(key, '关节名称');
    if (['__proto__', 'constructor', 'prototype'].includes(name)) throw new Error('关节名称无效');
    return [name, vector(angles, name + '的旋转')];
  });
  const fists = object(value.fists ?? {}, '手型');
  const thumbs = value.thumbs == null ? null : object(value.thumbs, '拇指内收');
  const forearmRoll = value.forearmRoll == null ? null : object(value.forearmRoll, '前臂轴向旋转');
  const hipShape = value.hipShape == null ? null : object(value.hipShape, '髋部形状');
  const thighRoll = value.thighRoll == null ? null : object(value.thighRoll, '大腿轴向旋转');
  const pinTargets = Object.entries(object(value.pins ?? {}, '脚位锁定')).map(([name, target]) => {
    if (name !== 'footL' && name !== 'footR') throw new Error('脚位锁定需要左脚或右脚');
    return [name, vector(target, '锁定脚位坐标')];
  });
  return {
    position: vector(value.position, '人物位置'),
    ...(value.attitude != null ? { attitude:vector(value.attitude, '身体倾转') } : {}),
    yaw: number(value.yaw ?? 0, '人物朝向'),
    joints: Object.fromEntries(joints),
    fists: { L: number(fists.L ?? 0, '左手握拳', 0, 1), R: number(fists.R ?? 0, '右手握拳', 0, 1) },
    ...(thumbs ? { thumbs: { L: number(thumbs.L ?? 0, '左拇指内收', 0, 1), R: number(thumbs.R ?? 0, '右拇指内收', 0, 1) } } : {}),
    ...(forearmRoll ? { forearmRoll: {
      L: number(forearmRoll.L ?? 0, '左前臂轴向旋转', -80, 80),
      R: number(forearmRoll.R ?? 0, '右前臂轴向旋转', -80, 80),
    } } : {}),
    ...(hipShape ? { hipShape: {
      width: number(hipShape.width ?? 1, '髋宽比例', HIP_WIDTH_LIMITS.min, HIP_WIDTH_LIMITS.max),
      offset: vector(hipShape.offset ?? ORIGIN, '髋部偏移', -.06, .06),
    } } : {}),
    ...(thighRoll ? { thighRoll: {
      L: number(thighRoll.L ?? 0, '左大腿轴向旋转', -180, 180),
      R: number(thighRoll.R ?? 0, '右大腿轴向旋转', -180, 180),
    } } : {}),
    ...(pinTargets.length ? { pins: Object.fromEntries(pinTargets) } : {}),
  };
}

function cameraView(value) {
  const position = vector(value.position, '机位坐标');
  const target = vector(value.target, '镜头目标');
  if (Math.hypot(...position.map((coordinate, i) => coordinate - target[i])) < 0.0001) {
    throw new Error('机位坐标和镜头目标需要分开');
  }
  return { position, target, fov: number(value.fov, '镜头视场角', 5, 135) };
}

function initialCameras() {
  return [
    { id: 'shot', name: '成片机位', position: [3.15, 1.65, 4.65], target: [0, 0.9, 0], fov: 34, keys: [] },
    { id: 'side', name: '侧视', position: [4.5, 1.15, 0.52], target: [0, 0.9, 0], fov: 39, keys: [] },
    { id: 'top', name: '俯视', position: [0, 5.65, 0.018], target: [0, 0, 0], fov: 41, keys: [] },
    { id: 'wide', name: '全景机位', position: [-2.7, 2.25, 5.8], target: [0, 0.83, 0], fov: 38, keys: [] },
  ];
}

export function createProject({ title = '红蓝排演', fps = 24, frameCount = 72 } = {}) {
  const actors = Object.fromEntries(ROLES.map(role => [
    role, [{ frame: 1, pose: neutralPose(role), mode: 'linear' }],
  ]));
  return {
    version: PROJECT_VERSION,
    title: text(title, '项目名称'),
    fps: number(fps, '帧率', 1, 120),
    frameCount: integer(frameCount, '总帧数', 1, MAX_FRAMES),
    actors,
    cameras: initialCameras(),
    cameraCuts: [{ frame: 1, cameraId: 'shot' }],
    contacts: [],
    recoveries: [],
    props: [],
    reference: null,
  };
}

export function createDemoProject() {
  const project = createProject({ title: '红蓝站位样例' });
  const blue = neutralPose('blue');
  const red = neutralPose('red');
  const blueLook = { ...blue, joints: { ...blue.joints, chest: [0, -6, -3], head: [-5, -12, 0] } };
  const attentiveRed = { ...red, joints: { ...red.joints, chest: [0, 4, 2], head: [-4, 9, 0] } };

  upsertPose(project, 'blue', 1, blue, 'hold');
  upsertPose(project, 'blue', 12, blue);
  upsertPose(project, 'blue', 30, blueLook, 'hold');
  upsertPose(project, 'blue', 53, blueLook);
  upsertPose(project, 'blue', 65, blue, 'hold');

  upsertPose(project, 'red', 1, red, 'hold');
  upsertPose(project, 'red', 21, red);
  upsertPose(project, 'red', 35, attentiveRed, 'hold');
  upsertPose(project, 'red', 53, attentiveRed);
  upsertPose(project, 'red', 68, red, 'hold');

  const shot = project.cameras[0];
  upsertCameraKey(project, 'shot', 1, shot);
  upsertCameraKey(project, 'shot', 29, {
    position: [2.4, 1.47, 4.2],
    target: [0, 0.94, 0],
    fov: 32,
  }, 'hold');
  upsertCameraCut(project, 39, 'wide');
  upsertCameraCut(project, 57, 'shot');
  return project;
}

function boundedFrame(project, frame) {
  const time = Number.isFinite(frame) ? frame : 1;
  return Math.max(1, Math.min(time, project.frameCount));
}

export function clampFrame(project, frame) {
  return Math.round(boundedFrame(project, frame));
}

export function frameToSeconds(project, frame) {
  return (boundedFrame(project, frame) - 1) / project.fps;
}

export function secondsToFrame(project, seconds) {
  return clampFrame(project, 1 + seconds * project.fps);
}

function indexAfter(track, frame) {
  let first = 0;
  let end = track.length;
  while (first < end) {
    const mid = Math.floor((first + end) / 2);
    if (track[mid].frame <= frame) first = mid + 1;
    else end = mid;
  }
  return first;
}

function setKey(track, entry) {
  const index = indexAfter(track, entry.frame);
  const existing = track[index - 1]?.frame === entry.frame;
  track.splice(existing ? index - 1 : index, existing ? 1 : 0, entry);
  return entry;
}

function removeKey(track, frame) {
  const index = indexAfter(track, frame) - 1;
  if (index < 0 || track[index].frame !== frame) return false;
  track.splice(index, 1);
  return true;
}

function interpolateTrack(track, frame, field, blend, fallback) {
  if (!track.length) return fallback;
  const index = indexAfter(track, frame);
  const before = track[Math.max(index - 1, 0)];
  const after = track[index];
  if (!index || !after || before.frame === frame || before.mode === 'hold') return before[field];
  return blend(before[field], after[field], (frame - before.frame) / (after.frame - before.frame));
}

function lerp(a, b, t) {
  return a + (b - a) * t;
}

function lerpAngle(a, b, t) {
  const delta = (((b - a + 180) % 360) + 360) % 360 - 180;
  const angle = a + delta * t;
  return (((angle + 180) % 360) + 360) % 360 - 180;
}

function lerpVector(a, b, t, mix = lerp) {
  return a.map((component, i) => mix(component, b[i], t));
}

function blendPose(a, b, t) {
  const names = new Set([...Object.keys(a.joints), ...Object.keys(b.joints)]);
  const joints = Object.fromEntries([...names].map(name => [
    name, lerpVector(
      Object.hasOwn(a.joints, name) ? a.joints[name] : ORIGIN,
      Object.hasOwn(b.joints, name) ? b.joints[name] : ORIGIN,
      // Each local channel is bounded by the rig. Wrapping can hit both limits.
      t,
    ),
  ]));
  return {
    position: lerpVector(a.position, b.position, t),
    ...(a.attitude || b.attitude ? { attitude:lerpVector(a.attitude ?? ORIGIN,b.attitude ?? ORIGIN,t) } : {}),
    yaw: lerpAngle(a.yaw, b.yaw, t),
    joints,
    fists: { L: lerp(a.fists.L, b.fists.L, t), R: lerp(a.fists.R, b.fists.R, t) },
    ...(a.thumbs || b.thumbs ? { thumbs: {
      L: lerp(a.thumbs?.L ?? 0, b.thumbs?.L ?? 0, t),
      R: lerp(a.thumbs?.R ?? 0, b.thumbs?.R ?? 0, t),
    } } : {}),
    ...(a.forearmRoll || b.forearmRoll ? { forearmRoll: {
      L: lerp(a.forearmRoll?.L ?? 0, b.forearmRoll?.L ?? 0, t),
      R: lerp(a.forearmRoll?.R ?? 0, b.forearmRoll?.R ?? 0, t),
    } } : {}),
    ...(a.hipShape || b.hipShape ? { hipShape: {
      width: lerp(a.hipShape?.width ?? 1, b.hipShape?.width ?? 1, t),
      offset: lerpVector(a.hipShape?.offset ?? ORIGIN, b.hipShape?.offset ?? ORIGIN, t),
    } } : {}),
    ...(a.thighRoll || b.thighRoll ? { thighRoll: {
      L: lerp(a.thighRoll?.L ?? 0, b.thighRoll?.L ?? 0, t),
      R: lerp(a.thighRoll?.R ?? 0, b.thighRoll?.R ?? 0, t),
    } } : {}),
    pins: a.pins,
  };
}

export function samplePose(project, role, frame) {
  const keys = project.actors[actorRole(role,project)];
  const time = boundedFrame(project, frame);
  const pose = interpolateTrack(keys, time, 'pose', blendPose, neutralPose(role));
  return poseValue(time < keys[0]?.frame ? { ...pose, pins: undefined } : pose);
}

export function poseKey(project, role, frame) {
  return project.actors[actorRole(role,project)].find(key => key.frame === frame) ?? null;
}

export function upsertPose(project, role, frame, pose, mode = 'linear') {
  return setKey(project.actors[actorRole(role,project)], {
    frame: frameNumber(project, frame), pose: poseValue(pose), mode: modeValue(mode),
  });
}

export function deletePose(project, role, frame) {
  return removeKey(project.actors[actorRole(role,project)], frame);
}

function findCamera(project, cameraId) {
  const camera = project.cameras.find(candidate => candidate.id === cameraId);
  if (!camera) throw new Error('找不到机位：' + cameraId);
  return camera;
}

function blendCamera(a, b, t) {
  return { position: lerpVector(a.position, b.position, t), target: lerpVector(a.target, b.target, t), fov: lerp(a.fov, b.fov, t) };
}

export function getActiveCameraId(project, frame) {
  const index = indexAfter(project.cameraCuts, boundedFrame(project, frame));
  return project.cameraCuts[index - 1].cameraId;
}

export function sampleCamera(project, frame, overrideId) {
  const time = boundedFrame(project, frame);
  const camera = findCamera(project, overrideId ?? getActiveCameraId(project, time));
  const keys = camera.keys[0]?.frame > 1
    ? [{ frame: 1, view: camera, mode: 'linear' }, ...camera.keys]
    : camera.keys;
  const instant = interpolateTrack(keys, time, 'view', blendCamera, camera);
  return {
    id: camera.id,
    name: camera.name,
    position: [...instant.position],
    target: [...instant.target],
    fov: instant.fov,
  };
}

function freshId(values, prefix) {
  let i = values.length + 1;
  while (values.some(value => value.id === prefix + i)) i += 1;
  return prefix + i;
}

export function upsertCamera(project, camera) {
  object(camera, '机位');
  const id = camera.id === undefined ? freshId(project.cameras, 'camera-') : text(camera.id, '机位标识');
  const index = project.cameras.findIndex(value => value.id === id);
  const prior = project.cameras[index];
  const entry = {
    id, name: text(camera.name ?? prior?.name ?? ('机位 ' + (project.cameras.length + 1)), '机位名称'),
    ...cameraView({ ...prior, ...camera }),
    keys: prior?.keys ?? [],
  };
  if (index < 0) project.cameras.push(entry);
  else project.cameras[index] = entry;
  return entry;
}

export function deleteCamera(project, cameraId) {
  const index = project.cameras.findIndex(camera => camera.id === cameraId);
  if (index < 0 || project.cameras.length === 1) return false;
  project.cameras.splice(index, 1);
  project.cameraCuts = project.cameraCuts.filter(key => key.cameraId !== cameraId);
  if (project.cameraCuts[0]?.frame !== 1) {
    project.cameraCuts.unshift({ frame: 1, cameraId: project.cameras[0].id });
  }
  return true;
}

export function upsertCameraKey(project, cameraId, frame, camera, mode = 'linear') {
  const track = findCamera(project, cameraId).keys;
  const instant = sampleCamera(project, frame, cameraId);
  return setKey(track, { frame: frameNumber(project, frame), view: cameraView({ ...instant, ...camera }), mode: modeValue(mode) });
}

export function cameraKey(project, cameraId, frame) {
  return findCamera(project, cameraId).keys.find(key => key.frame === frame) ?? null;
}

export function deleteCameraKey(project, cameraId, frame) {
  return removeKey(findCamera(project, cameraId).keys, frame);
}

export function upsertCameraCut(project, frame, cameraId) {
  return setKey(project.cameraCuts, {
    frame: frameNumber(project, frame),
    cameraId: findCamera(project, cameraId).id,
  });
}

export function deleteCameraCut(project, frame) {
  return frame > 1 && removeKey(project.cameraCuts, frame);
}

function contactPart(project,value) {
  object(value, '接触部位');
  return { role: actorRole(value.role,project), joint: text(value.joint, '接触关节') };
}

function contactValue(project, value) {
  object(value, '交接事件');
  if (value.kind !== 'touch' && value.kind !== 'avoid') throw new Error('交接事件类型无效');
  const start = frameNumber(project, value.start);
  const end = frameNumber(project, value.end ?? start);
  const a = contactPart(project,value.a);
  const b = contactPart(project,value.b);
  if (start > end || a.role === b.role) throw new Error('交接需要两位角色与有效时间段');
  return {
    id: text(value.id, '交接标识'),
    name: text(value.name ?? (value.kind === 'touch' ? '接触' : '避开'), '交接名称'),
    start, end, kind: value.kind, a, b,
    threshold: number(value.threshold ?? 0.08, '表面间距阈值', 0, 5),
  };
}

export function upsertContact(project, value) {
  const entry = contactValue(project, { ...value, id: value.id ?? freshId(project.contacts, 'contact-') });
  const index = project.contacts.findIndex(contact => contact.id === entry.id);
  if (index < 0) project.contacts.push(entry);
  else project.contacts[index] = entry;
  project.contacts.sort((a, b) => a.start - b.start);
  return entry;
}

export function deleteContact(project, id) {
  const index = project.contacts.findIndex(contact => contact.id === id);
  if (index < 0) return false;
  project.contacts.splice(index, 1);
  return true;
}

export function activeContacts(project, frame) {
  const time = boundedFrame(project, frame);
  return project.contacts.filter(contact => contact.start <= time && time <= contact.end);
}

function recoveryValue(project, value) {
  object(value, '收势段');
  const start = frameNumber(project,value.start);
  const end = frameNumber(project,value.end);
  const next = frameNumber(project,value.next);
  if (start > end || end > next) throw new Error('收势需按落位、保持结束、下个关键姿势的顺序标记');
  if (!['L','R'].includes(value.side)) throw new Error('收势需选择左臂或右臂');
  return { id:text(value.id,'收势标识'), role:actorRole(value.role,project), side:value.side, start, end, next };
}

export function upsertRecovery(project, value) {
  const entry = recoveryValue(project,{ ...value, id:value.id ?? freshId(project.recoveries,'recovery-') });
  const index = project.recoveries.findIndex(span=>span.id===entry.id);
  if (index < 0) project.recoveries.push(entry);
  else project.recoveries[index] = entry;
  project.recoveries.sort((a,b)=>a.start-b.start);
  return entry;
}

export function deleteRecovery(project, id) {
  const index = project.recoveries.findIndex(span=>span.id===id);
  if (index < 0) return false;
  project.recoveries.splice(index,1);
  return true;
}

function referenceEvidenceValue(project, value) {
  const record = object(value, '原片姿态证据');
  const frame = integer(record.frame, '原片帧号', 1, Number.MAX_SAFE_INTEGER);
  const role = actorRole(record.role, project);
  const { type, expected, certainty } = record;
  if (typeof type !== 'string' || typeof expected !== 'string' ||
      !Object.hasOwn(EVIDENCE_VALUES, type) || !Object.hasOwn(EVIDENCE_VALUES[type], expected)) {
    throw new Error('原片证据类型或预期关系无效');
  }
  if (!['visible', 'inferred', 'unknown'].includes(certainty)) throw new Error('原片证据来源无效');
  const sourceFrames = [...new Set(list(record.sourceFrames ?? [], '证据帧号').map(sourceFrame =>
    integer(sourceFrame, '证据帧号', 1, Number.MAX_SAFE_INTEGER)))].sort((a, b) => a - b);
  if (certainty !== 'unknown' && !sourceFrames.length) throw new Error('已判断的原片关系需要证据帧号');
  if (record.note != null && typeof record.note !== 'string') throw new Error('原片证据说明格式错误');
  const entry = { frame, role, type, expected, certainty, sourceFrames, note: record.note?.trim() ?? '' };
  if (record.otherRole != null) {
    entry.otherRole = actorRole(record.otherRole, project);
    if (entry.otherRole === role) throw new Error('需选择另一位角色');
  }
  if (record.otherSide != null) {
    if (!['L', 'R'].includes(record.otherSide)) throw new Error('原片证据部位侧别无效');
    entry.otherSide = record.otherSide;
  }
  if (record.points != null) entry.points = list(record.points, '原片标注点').map(value => {
    const point = object(value, '原片标注点');
    if (point.label != null && typeof point.label !== 'string') throw new Error('原片标注点说明格式错误');
    return {
      x: number(point.x, '原片标注点横坐标', 0, 1), y: number(point.y, '原片标注点纵坐标', 0, 1),
      label: point.label?.trim() ?? '',
    };
  });
  return entry;
}

const evidenceKey = ({ frame, role, type }) => [frame, role, type].join(':');

export function upsertReferenceEvidence(project, value) {
  const entry = referenceEvidenceValue(project, value);
  project.reference ??= { name: '', fps: project.fps, inFrame: 1 };
  const evidence = project.reference.evidence ??= [];
  const index = evidence.findIndex(record => evidenceKey(record) === evidenceKey(entry));
  if (index < 0) evidence.push(entry);
  else evidence[index] = entry;
  evidence.sort((a, b) => a.frame - b.frame);
  return entry;
}

export function deleteReferenceEvidence(project, frame, role, type) {
  const evidence = project.reference?.evidence;
  const key = evidenceKey({ frame, role, type });
  const index = evidence?.findIndex(record => evidenceKey(record) === key) ?? -1;
  if (index < 0) return false;
  evidence.splice(index, 1);
  return true;
}

function alignmentGuidesValue(project, frame, guides) {
  const entries = guides.map(raw => {
    const guide = cleanAlignmentGuide(raw);
    if (guide.frame !== frame || !guide.source) throw new Error('标注需对应当前帧和原图');
    actorRole(guide.role, project);
    const interaction = guide.definition?.interaction;
    if (interaction && actorRole(interaction.role, project) === guide.role) {
      throw new Error('互动对象需是另一位演员');
    }
    for (const point of Object.values(guide.points)) {
      if (!point.occludedBy || ['self', 'scene'].includes(point.occludedBy)) continue;
      if (actorRole(point.occludedBy, project) === guide.role) throw new Error('自身遮挡需单独标明');
    }
    return guide;
  });
  unique(entries.map(guide => guide.role), '姿态标注角色');
  if (entries.some(guide => !sameAlignmentSource(guide.source, entries[0].source))) {
    throw new Error('同帧角色需使用同一张原图');
  }
  if (entries.some((guide, index) => entries.slice(0, index).some(other => sameLockedActor(guide, other)))) {
    throw new Error('两个角色不能锁定相同的身份线索或圈选');
  }
  return entries;
}

const sortAlignmentGuides = (a, b) => a.frame - b.frame || a.role.localeCompare(b.role);

export function replaceFrameAlignmentGuides(project, frame, guides) {
  frameNumber(project, frame);
  const entries = alignmentGuidesValue(project, frame, guides);
  const updated = [...(project.poseAlignment ?? []).filter(guide => guide.frame !== frame), ...entries];
  if (updated.length) project.poseAlignment = updated.sort(sortAlignmentGuides);
  else delete project.poseAlignment;
}

export function resizeProject(project, frameCount) {
  const count = integer(frameCount, '总帧数', 1, MAX_FRAMES);
  if (count < project.frameCount) {
    if (project.poseAlignment) project.poseAlignment = project.poseAlignment.filter(guide => guide.frame <= count);
    for (const role of projectRoles(project)) {
      const keys = project.actors[role];
      if (keys.some(key => key.frame > count) && !poseKey(project, role, count)) {
        upsertPose(project, role, count, samplePose(project, role, count));
      }
      project.actors[role] = keys.filter(key => key.frame <= count);
    }
    for (const camera of project.cameras) {
      if (camera.keys.some(key => key.frame > count) && !cameraKey(project, camera.id, count)) {
        upsertCameraKey(project, camera.id, count, sampleCamera(project, count, camera.id));
      }
      camera.keys = camera.keys.filter(key => key.frame <= count);
    }
    if (project.cast) for (const actor of project.cast) {
      if (actor.active) actor.active = actor.active.filter(range => range.start <= count).map(range => ({ ...range,end:Math.min(count,range.end) }));
    }
    project.cameraCuts = project.cameraCuts.filter(cut => cut.frame <= count);
    project.contacts = project.contacts.filter(contact => contact.start <= count).map(contact => ({
      ...contact, end: Math.min(contact.end, count),
    }));
    project.recoveries = project.recoveries.filter(span=>span.start<=count).map(span=>({
      ...span, end:Math.min(span.end,count), next:Math.min(span.next,count),
    }));
    if (project.weightBeats) {
      project.weightBeats = project.weightBeats.filter(beat => beat.start <= count).map(beat => ({
        ...beat, end: Math.min(beat.end, count),
      }));
    }
  }
  project.frameCount = count;
  return project;
}

function unique(values, field) {
  if (new Set(values).size !== values.length) throw new Error(field + '有重复值');
}

function sortedTrack(keys, field) {
  keys.sort((a, b) => a.frame - b.frame);
  unique(keys.map(key => key.frame), field);
  return keys;
}

function propValue(project,value) {
  object(value, '道具');
  if (!['box', 'cylinder'].includes(value.type)) throw new Error('道具类型无效');
  const prop = {
    id: text(value.id, '道具标识'), type: value.type,
    position: vector(value.position, '道具位置'), size: vector(value.size, '道具大小', 0.001),
  };
  if (value.start != null) prop.start = integer(value.start, '道具出现帧', 1, MAX_FRAMES);
  if (value.color != null) prop.color = integer(value.color, '道具颜色', 0, 0xffffff);
  if (value.attachment != null) {
    const link = object(value.attachment, '道具挂点');
    if (!['handL', 'handR'].includes(link.joint)) throw new Error('道具挂点需要左手或右手');
    prop.attachment = {
      role: actorRole(link.role,project), joint: link.joint,
      rotation: vector(link.rotation ?? ORIGIN, '道具局部旋转'),
    };
  }
  return prop;
}

export function validateProject(source) {
  const value = typeof source === 'string' ? JSON.parse(source) : source;
  object(value, '项目');
  if (value.version !== PROJECT_VERSION) throw new Error('项目版本不受支持');
  const project = createProject({ title: value.title, fps: value.fps, frameCount: value.frameCount });

  if (value.cast != null) {
    project.cast = list(value.cast,'演员设置').map(item => {
      const actor = object(item,'演员');
      const id = text(actor.id,'演员标识');
      if (!/^(blue|red|actor-[a-z0-9-]+)$/.test(id)) throw new Error('演员标识无效');
      const entry = { id,name:text(actor.name,'演员名称'),model:actorRole(actor.model) };
      if (actor.color != null) entry.color = integer(actor.color,'演员颜色',0,0xffffff);
      if (actor.active != null) entry.active = list(actor.active,'演员在场区间').map(range => {
        object(range,'演员在场区间');
        const start = frameNumber(project,range.start);
        const end = frameNumber(project,range.end);
        if (start > end) throw new Error('演员在场区间无效');
        return {start,end};
      });
      return entry;
    });
    unique(project.cast.map(actor => actor.id),'演员标识');
  }
  if (value.openStage === true) project.openStage = true;
  object(value.actors, '角色轨道');
  for (const role of projectRoles(project)) {
    project.actors[role] = sortedTrack(list(value.actors[role], '姿态轨道').map(key => ({
      frame: frameNumber(project, key.frame), pose: poseValue(key.pose), mode: modeValue(key.mode ?? 'linear'),
    })), '姿态帧号');
  }

  project.cameras = list(value.cameras, '机位轨道').map(camera => ({
    id: text(camera.id, '机位标识'), name: text(camera.name, '机位名称'), ...cameraView(camera),
    keys: sortedTrack(list(camera.keys ?? [], '机位关键帧').map(key => ({
      frame: frameNumber(project, key.frame), view: cameraView(key.view), mode: modeValue(key.mode ?? 'linear'),
    })), '机位关键帧'),
  }));
  unique(project.cameras.map(camera => camera.id), '机位标识');
  if (!project.cameras.length) throw new Error('项目至少要保留一个机位');
  project.cameraCuts = sortedTrack(list(value.cameraCuts, '切镜轨道').map(cut => ({
    frame: frameNumber(project, cut.frame), cameraId: findCamera(project, cut.cameraId).id,
  })), '切镜帧号');
  if (project.cameraCuts[0]?.frame !== 1) throw new Error('第 1 帧需要一个成片机位');

  project.contacts = list(value.contacts ?? [], '交接轨道').map(contact => contactValue(project, contact));
  unique(project.contacts.map(contact => contact.id), '交接标识');
  project.contacts.sort((a, b) => a.start - b.start);

  project.recoveries = list(value.recoveries ?? [],'收势轨道').map(span=>recoveryValue(project,span));
  unique(project.recoveries.map(span=>span.id),'收势标识');
  project.recoveries.sort((a,b)=>a.start-b.start);

  if (value.weightBeats != null) {
    project.weightBeats = list(value.weightBeats, '重量与调度复核').map(item => {
      const beat = object(item, '复核条目');
      const start = frameNumber(project, beat.start);
      const end = frameNumber(project, beat.end);
      if (end < start) throw new Error('重量与调度复核帧段无效');
      if (!['shot', 'top', 'side'].includes(beat.view)) throw new Error('复核视角无效');
      return {
        start, end, view: beat.view,
        label: text(beat.label, '复核名称'),
        description: text(beat.description, '复核说明'),
      };
    }).sort((a, b) => a.start - b.start);
  }

  project.props = list(value.props ?? [], '道具列表').map(item => propValue(project,item));
  unique(project.props.map(prop => prop.id), '道具标识');
  if (value.reference !== null && value.reference !== undefined) {
    const sourceMeta = object(value.reference, '参考视频');
    project.reference = {
      name: sourceMeta.name === '' ? '' : text(sourceMeta.name, '参考视频名称'),
      fps: number(sourceMeta.fps ?? project.fps, '参考帧率', 1, 120),
      inFrame: integer(sourceMeta.inFrame ?? 1, '参考起始帧', 1, Number.MAX_SAFE_INTEGER),
    };
    if (sourceMeta.motionKeys != null) {
      project.reference.motionKeys = list(sourceMeta.motionKeys, '原片复核帧').map(item => {
        const key = object(item, '原片复核帧');
        const joint = text(key.joint, '复核关节');
        if (!/^(forearm|shin)[LR]$/.test(joint)) throw new Error('复核关节无效');
        return {
          frame: integer(key.frame, '原片复核帧号', 1, Number.MAX_SAFE_INTEGER),
          actor: actorRole(key.actor,project),
          joint,
          extension: number(key.extension, '肢体舒展比例', 0, 1),
          ...(key.label ? { label: text(key.label, '复核说明') } : {}),
        };
      });
    }
    if (sourceMeta.evidence != null) {
      project.reference.evidence = list(sourceMeta.evidence, '原片姿态证据')
        .map(item => referenceEvidenceValue(project, item)).sort((a, b) => a.frame - b.frame);
      unique(project.reference.evidence.map(evidenceKey), '原片姿态证据');
    }
  }
  if (value.poseAlignment != null) {
    const byFrame = new Map();
    for (const guide of list(value.poseAlignment, '姿态标注')) {
      const frame = frameNumber(project, guide?.frame);
      const guides = byFrame.get(frame) ?? [];
      guides.push(guide);
      byFrame.set(frame, guides);
    }
    const guides = [...byFrame].flatMap(([frame, records]) => alignmentGuidesValue(project, frame, records));
    if (guides.length) project.poseAlignment = guides.sort(sortAlignmentGuides);
  }
  return project;
}
