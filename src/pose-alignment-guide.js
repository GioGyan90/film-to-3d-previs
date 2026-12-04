import { ALIGN_POINTS } from './pose-alignment-core.js';
import { normalizeActorMask } from './pose-alignment-model.js';
import { cleanActionDefinition } from './pose-action-definition.js';

export const MARK_STATES = { confirmed: '已确认', suggested: '模型建议', occluded: '已标遮挡', unknown: '待复核' };
export const REVIEW_STATES = { occluded: '模型报遮挡', outOfFrame: '模型报出画', unknown: '模型未确定' };
export const REVIEW_REASONS = {
  'outside-actor': '圈选外', 'competing-actor': '演员范围重叠', 'white-mask': '白色遮罩无可见证据', omitted: '模型漏报',
};
export const SUPPORT_CHOICES = { left: ['L'], right: ['R'], both: ['L', 'R'], none: [] };
export const ALIGNMENT_ISOLATION_MAX_BYTES = 1024 * 1024;
const PNG_DATA_URL = 'data:image/png;base64,';

const POINTS = new Map(ALIGN_POINTS.map(point => [point.id, point]));
const normalized = value => Number.isFinite(value) && value >= 0 && value <= 1;

export const isInImage = point => normalized(point?.x) && normalized(point?.y);

export async function alignmentImageDigest(buffer) {
  if (!globalThis.crypto?.subtle) return undefined;
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', buffer));
  return Array.from(digest, value => value.toString(16).padStart(2, '0')).join('');
}

export function alignmentSourceMetadata(image) {
  if (image == null) return null;
  const { name = '', width, height, digest } = image;
  if (typeof name !== 'string' || name.length > 500 || ![width, height].every(value => Number.isSafeInteger(value) && value > 1)) {
    throw new Error('标注文件中的原图信息无效');
  }
  if (digest != null && !/^[a-f0-9]{64}$/.test(digest)) throw new Error('标注文件中的原图指纹无效');
  return { name, width, height, ...(digest && { digest }) };
}

export function sameAlignmentSource(first, second) {
  return Boolean(first && second && first.width === second.width && first.height === second.height &&
    (first.digest && second.digest ? first.digest === second.digest : first.name === second.name));
}

export function cleanAlignmentIsolationImage(image, source) {
  if (image == null) return null;
  const { name, width, height, url } = image;
  if (!source || width !== source.width || height !== source.height) {
    throw new Error('隔离图必须与当前原图像素尺寸相同。');
  }
  const error = '隔离图需为有效的 PNG，大小不超过 1 MB。';
  if (typeof name !== 'string' || name.trim().length === 0 || name.length > 500 ||
      typeof url !== 'string' || !url.startsWith(PNG_DATA_URL) ||
      url.length > PNG_DATA_URL.length + Math.ceil(ALIGNMENT_ISOLATION_MAX_BYTES / 3) * 4) {
    throw new Error(error);
  }
  const payload = url.slice(PNG_DATA_URL.length);
  if (!payload.startsWith('iVBORw0KGgo') || payload.length < 32 || payload.length % 4 ||
      !/^[A-Za-z0-9+/]+={0,2}$/.test(payload)) throw new Error(error);
  const header = atob(payload.slice(0, 32));
  const dimensions = new DataView(Uint8Array.from(header.slice(12), char => char.charCodeAt(0)).buffer);
  if (header.slice(12, 16) !== 'IHDR' || dimensions.getUint32(4) !== width || dimensions.getUint32(8) !== height) {
    throw new Error('隔离图的 PNG 尺寸与原图不一致。');
  }
  const padding = payload.endsWith('==') ? 2 : payload.endsWith('=') ? 1 : 0;
  if (payload.length * 3 / 4 - padding > ALIGNMENT_ISOLATION_MAX_BYTES) throw new Error(error);
  return { name: name.trim(), width, height, url };
}

export function sameLockedActor(first, second) {
  if (!first.identity?.locked || !second.identity?.locked) return false;
  const identityKey = value => value.normalize('NFKC').trim().toLowerCase();
  if (identityKey(first.identity.label) === identityKey(second.identity.label)) return true;
  const from = first.actorMask.vertices;
  const to = second.actorMask.vertices;
  return from.length === to.length && from.every(a => to.some(b => Math.hypot(a.x - b.x, a.y - b.y) < .001));
}

export function cleanAlignmentPoints(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('标注文件缺少点位对象');
  return Object.fromEntries(Object.entries(raw).flatMap(([id, point]) => {
    if (!POINTS.has(id)) return [];
    if (!Object.hasOwn(MARK_STATES, point?.state) ||
        (!isInImage(point) && !['occluded', 'unknown'].includes(point.state))) {
      throw new Error(`${POINTS.get(id).label}的坐标或状态无效`);
    }
    const positioned = isInImage(point) && point.state !== 'unknown';
    const occluder = point.state === 'occluded' && typeof point.occludedBy === 'string' && point.occludedBy.trim();
    return [[id, { x: positioned ? point.x : null, y: positioned ? point.y : null, state: point.state,
      ...(occluder && { occludedBy: occluder }) }]];
  }));
}

export function cleanAlignmentGuide(raw) {
  if (raw?.version !== 1) throw new Error('标注版本无效');
  const source = alignmentSourceMetadata(raw.source);
  const points = cleanAlignmentPoints(raw.points);
  const actorMask = normalizeActorMask(raw.actorMask);
  const isolationImage = cleanAlignmentIsolationImage(raw.isolationImage, source);
  if (isolationImage && (!raw.role || !Number.isSafeInteger(raw.frame) || raw.frame < 1)) {
    throw new Error('隔离图需对应当前帧和当前演员。');
  }
  const reviews = Object.fromEntries(Object.entries(raw.reviews ?? {}).filter(([id, status]) =>
    POINTS.has(id) && Object.hasOwn(REVIEW_STATES, status) && !points[id],
  ));
  const reviewReasons = Object.fromEntries(Object.entries(raw.reviewReasons ?? {}).filter(([id, reason]) =>
    reviews[id] === 'unknown' && Object.hasOwn(REVIEW_REASONS, reason),
  ));
  const support = raw.support ?? 'original';
  if (support !== 'original' && !Object.hasOwn(SUPPORT_CHOICES, support)) throw new Error('支撑脚选项无效');
  const label = raw.identity?.label;
  if (label != null && (typeof label !== 'string' || label.length > 100)) throw new Error('原图演员线索无效');
  const identity = typeof label === 'string' && label.trim() ? { label: label.trim(), locked: raw.identity.locked === true } : null;
  if (identity?.locked && (!actorMask || !source || !raw.role || !raw.frame)) throw new Error('需为该人物保存同帧原图和演员圈选');
  const definition = cleanActionDefinition(raw.definition);
  if (definition?.locked && !identity?.locked) throw new Error('请先锁定动作对应的原图演员');
  return { version: 1, frame: raw.frame, role: raw.role, source, points, reviews, support,
    ...(Object.keys(reviewReasons).length && { reviewReasons }),
    ...(actorMask && { actorMask }), ...(isolationImage && { isolationImage }),
    ...(identity && { identity }), ...(definition && { definition }) };
}
