import { requestModelAdvice } from './model-api.js';
import { ALIGN_POINTS } from './pose-alignment-core.js';

const GRID_COLUMNS = 'ABCDEFGH';
const MAX_IMAGE_LENGTH = 450 * 1024;
const MAX_CROP_SIDE = 680;
const GEOMETRY_EPSILON = 1e-9;
const POINT_IDS = new Set(ALIGN_POINTS.map(point => point.id));
const CELL_PATTERN = /^([A-H])([1-8])$/;
const UNLOCATED_STATUSES = ['occluded', 'outOfFrame', 'unknown'];
const REVIEW_STATES = ['confirmed', 'occluded', 'unknown'];
const DISCOVERY_FIELDS = ['identity', 'side', 'evidence', 'occlusion', 'torsoAxis', 'torsoTilt', 'torsoFacing', 'footSupport', 'raisedLeg'];
const CONTRADICTORY_VISIBILITY = [
  /遮[挡擋蔽]|未知|出[框屏]|[图圖片面框]外|不(?:太)?[确確]定|(?:无法|無法|未能)(?:辨[认認]|[确確][认認定]|判[断斷定])|看不[到清见見]|不可[见見]|可能(?:是|位于|位於|在)|也可能|猜[测測]/,
  /\b(?:occluded|unknown|out[ -]*of[ -]*frame|off[ -]*screen|obscured|uncertain|maybe|perhaps|possibly|invisible|not\s+(?:clearly\s+)?visible|can(?:not|'t)\s+(?:see|identify|tell)|not\s+(?:sure|certain))\b/i,
];
const MODEL_GROUPS = new Map([
  ['torso', ['torso']], ['body', ['torso']],
  ['armL', ['armL']], ['leftArm', ['armL']],
  ['armR', ['armR']], ['rightArm', ['armR']],
  ['legs', ['legL', 'legR']], ['legL', ['legL']], ['legR', ['legR']],
]);

function normalized(value) {
  return Number.isFinite(value) && value >= 0 && value <= 1;
}

function polygonAreaTwice(vertices) {
  return vertices.reduce((area, vertex, index) => {
    const next = vertices[(index + 1) % vertices.length];
    return area + vertex.x * next.y - vertex.y * next.x;
  }, 0);
}

function edgeSide(a, b, point) {
  return (b.x - a.x) * (point.y - a.y) - (b.y - a.y) * (point.x - a.x);
}

function onEdge(a, b, point) {
  return Math.abs(edgeSide(a, b, point)) <= GEOMETRY_EPSILON &&
    point.x >= Math.min(a.x, b.x) - GEOMETRY_EPSILON && point.x <= Math.max(a.x, b.x) + GEOMETRY_EPSILON &&
    point.y >= Math.min(a.y, b.y) - GEOMETRY_EPSILON && point.y <= Math.max(a.y, b.y) + GEOMETRY_EPSILON;
}

function edgesIntersect(a, b, c, d) {
  const opposite = (first, second) => (first > GEOMETRY_EPSILON && second < -GEOMETRY_EPSILON) ||
    (second > GEOMETRY_EPSILON && first < -GEOMETRY_EPSILON);
  return (opposite(edgeSide(a, b, c), edgeSide(a, b, d)) && opposite(edgeSide(c, d, a), edgeSide(c, d, b))) ||
    onEdge(a, b, c) || onEdge(a, b, d) || onEdge(c, d, a) || onEdge(c, d, b);
}

export function normalizeActorMask(actorMask) {
  if (actorMask == null) return null;
  const error = '请用 3 到 40 个点圈选人物，圈选边界须有面积且不能交叉。';
  const input = Array.isArray(actorMask) ? actorMask : actorMask.vertices;
  if (!Array.isArray(input) || input.length < 3 || input.length > 40) throw new Error(error);
  const vertices = [];
  for (const point of input) {
    if (Array.isArray(point) && point.length !== 2) throw new Error(error);
    const x = Array.isArray(point) ? point[0] : point?.x;
    const y = Array.isArray(point) ? point[1] : point?.y;
    if (!normalized(x) || !normalized(y)) throw new Error(error);
    vertices.push({ x, y });
  }
  const first = vertices[0];
  const last = vertices.at(-1);
  if (first.x === last.x && first.y === last.y) vertices.pop();
  if (vertices.length < 3 || Math.abs(polygonAreaTwice(vertices)) <= GEOMETRY_EPSILON) throw new Error(error);
  for (let i = 0; i < vertices.length; i += 1) {
    const a = vertices[i];
    const b = vertices[(i + 1) % vertices.length];
    if (Math.hypot(a.x - b.x, a.y - b.y) <= GEOMETRY_EPSILON) throw new Error(error);
    for (let j = i + 2; j < vertices.length; j += 1) {
      if (i === 0 && j === vertices.length - 1) continue;
      if (edgesIntersect(a, b, vertices[j], vertices[(j + 1) % vertices.length])) throw new Error(error);
    }
  }
  return { vertices };
}

function actorBounds({ vertices }) {
  const xs = vertices.map(point => point.x);
  const ys = vertices.map(point => point.y);
  const x = Math.min(...xs);
  const y = Math.min(...ys);
  return { x, y, width: Math.max(...xs) - x, height: Math.max(...ys) - y };
}

export function actorContains(mask, point) {
  if (!mask || !point || !normalized(point.x) || !normalized(point.y)) return false;
  const { vertices } = mask;
  let inside = false;
  for (let i = 0; i < vertices.length; i += 1) {
    const a = vertices[i];
    const b = vertices[(i + 1) % vertices.length];
    if (onEdge(a, b, point)) return true;
    if ((a.y > point.y) !== (b.y > point.y) && point.x < a.x + (b.x - a.x) * (point.y - a.y) / (b.y - a.y)) {
      inside = !inside;
    }
  }
  return inside;
}

function actorIntersectsRegion({ vertices }, region) {
  const boundaries = [
    ['x', region.x, 1], ['x', region.x + region.width, -1],
    ['y', region.y, 1], ['y', region.y + region.height, -1],
  ];
  let clipped = vertices;
  for (const [axis, boundary, direction] of boundaries) {
    if (!clipped.length) return false;
    const next = [];
    let previous = clipped.at(-1);
    for (const point of clipped) {
      const before = direction * (previous[axis] - boundary) >= 0;
      const inside = direction * (point[axis] - boundary) >= 0;
      if (before !== inside) {
        const weight = (boundary - previous[axis]) / (point[axis] - previous[axis]);
        next.push({ x: previous.x + (point.x - previous.x) * weight, y: previous.y + (point.y - previous.y) * weight });
      }
      if (inside) next.push(point);
      previous = point;
    }
    clipped = next;
  }
  return Math.abs(polygonAreaTwice(clipped)) > GEOMETRY_EPSILON;
}

function cropRegion(region) {
  if (region == null) return { x: 0, y: 0, width: 1, height: 1 };
  const { x, y, width, height } = region;
  if (![x, y, width, height].every(normalized) || width <= 0 || height <= 0 ||
      x + width > 1 + 1e-9 || y + height > 1 + 1e-9 || x >= 1 || y >= 1) {
    throw new Error('请选择原片内有面积的复核区域。');
  }
  return { x, y, width: Math.min(width, 1 - x), height: Math.min(height, 1 - y) };
}

function taskPoints(group, marks, region, pointId, actorMask) {
  const groups = MODEL_GROUPS.get(group);
  if (!groups) throw new Error('每次请选择躯干、单侧手臂或腿部。');
  if (pointId != null) {
    const point = ALIGN_POINTS.find(point => point.id === pointId);
    if (!point || !groups.includes(point.group)) throw new Error('请选择本组里的一个关节点。');
    if (REVIEW_STATES.includes(marks?.[pointId]?.state)) {
      throw new Error('这个点已有人工标记。请清除标记后再请求建议。');
    }
  }
  const pending = [];
  const known = [];
  for (const point of ALIGN_POINTS) {
    if (!groups.includes(point.group)) continue;
    const mark = marks?.[point.id];
    if (mark?.state === 'occluded' || mark?.state === 'unknown') continue;
    if (mark?.state === 'confirmed' && normalized(mark.x) && normalized(mark.y)) {
      const x = (mark.x - region.x) / region.width;
      const y = (mark.y - region.y) / region.height;
      if (normalized(x) && normalized(y) && (!actorMask || actorContains(actorMask, mark))) {
        known.push({ id: point.id, x, y });
      }
    } else if (pointId == null || point.id === pointId) {
      pending.push(point);
    }
  }
  return { pending, known };
}

async function loadDrawable(image) {
  if (typeof image?.url === 'string') image = image.url;
  if (typeof image !== 'string' && !(image instanceof Blob)) return image;
  if (typeof image === 'string') {
    const dataImage = /^data:image\/(?:jpeg|png|webp);base64,/i.test(image);
    const localBlob = image.startsWith('blob:' + location.origin + '/');
    if (!dataImage && !localBlob) throw new Error('请选择原片截图或工作台内的当前画面。');
  }
  const url = typeof image === 'string' ? image : URL.createObjectURL(image);
  const drawable = new Image();
  try {
    drawable.src = url;
    await drawable.decode();
    return drawable;
  } catch {
    throw new Error('无法读取原片截图。');
  } finally {
    if (typeof image !== 'string') URL.revokeObjectURL(url);
  }
}

function drawableSize(drawable) {
  if (!drawable || (drawable.videoWidth != null && drawable.readyState < 2)) {
    throw new Error('请先加载原片并等待当前画面显示。');
  }
  const width = drawable.videoWidth ?? drawable.naturalWidth ?? drawable.width;
  const height = drawable.videoHeight ?? drawable.naturalHeight ?? drawable.height;
  if (!(width > 0) || !(height > 0)) throw new Error('当前原片画面不可用。');
  return { width, height };
}

async function loadRecognitionPhoto(image, isolationImage) {
  const drawable = await loadDrawable(isolationImage ?? image);
  const size = drawableSize(drawable);
  if (isolationImage) {
    const source = image?.url && image.width > 1 && image.height > 1
      ? image : drawableSize(await loadDrawable(image));
    if (size.width !== source.width || size.height !== source.height) {
      throw new Error('隔离图必须与当前原图像素尺寸相同。');
    }
  }
  return { drawable, size };
}

async function whiteoutCoverage(sourceImage, isolatedDrawable, size) {
  const mask = document.createElement('canvas');
  const factor = Math.min(1, 960 / Math.max(size.width, size.height));
  const width = mask.width = Math.round(size.width * factor);
  const height = mask.height = Math.round(size.height * factor);
  const context = mask.getContext('2d', { willReadFrequently: true });
  if (!context) throw new Error('当前浏览器无法读取白底隔离图。');
  function pixels(photo) {
    context.fillStyle = '#fff';
    context.fillRect(0, 0, width, height);
    context.drawImage(photo, 0, 0, width, height);
    return context.getImageData(0, 0, width, height).data;
  }
  const original = pixels(await loadDrawable(sourceImage));
  const isolated = pixels(isolatedDrawable);
  const neutral = (image, offset, threshold) => Math.min(image[offset], image[offset + 1], image[offset + 2]) >= threshold;
  return ({ x, y }) => {
    const column = Math.min(width - 1, Math.floor(x * width));
    const row = Math.min(height - 1, Math.floor(y * height));
    let replaced = false;
    for (let sy = Math.max(0, row - 1); sy <= Math.min(height - 1, row + 1); sy++) {
      for (let sx = Math.max(0, column - 1); sx <= Math.min(width - 1, column + 1); sx++) {
        const offset = (sy * width + sx) * 4;
        if (!neutral(isolated, offset, 250)) return false;
        if (!neutral(original, offset, 230)) replaced = true;
      }
    }
    return replaced;
  };
}

function identityCue(label) {
  return typeof label === 'string' ? label.trim().replace(/\s+/g, ' ').slice(0, 100) : '';
}

function normalizeCompetingMasks(masks = []) {
  if (!Array.isArray(masks)) throw new Error('其他演员圈选格式无效。');
  return masks.filter(Boolean).map(mask => normalizeActorMask(mask.actorMask ?? mask));
}

function encodeTask(canvas) {
  let encoded = canvas.toDataURL('image/jpeg', 0.82);
  if (encoded.length > MAX_IMAGE_LENGTH) encoded = canvas.toDataURL('image/jpeg', 0.66);
  if (!encoded.startsWith('data:image/jpeg;base64,') || encoded.length > MAX_IMAGE_LENGTH) {
    throw new Error('局部截图无法编码，请缩小复核区域。');
  }
  return encoded;
}

function drawTaskPhoto(context, drawable, source, region, view, actorMask, isolationImage) {
  const { left, top, width, height } = view;
  context.fillStyle = isolationImage ? '#fff' : '#e7eaed';
  context.fillRect(0, 0, context.canvas.width, context.canvas.height);
  context.save();
  if (actorMask) {
    context.beginPath();
    actorMask.vertices.forEach((point, index) => {
      const x = left + (point.x - region.x) / region.width * width;
      const y = top + (point.y - region.y) / region.height * height;
      if (index === 0) context.moveTo(x, y);
      else context.lineTo(x, y);
    });
    context.closePath();
    context.clip();
  }
  try {
    context.drawImage(drawable, source.width * region.x, source.height * region.y,
      source.width * region.width, source.height * region.height, left, top, width, height);
  } finally {
    context.restore();
  }
}

function drawGrid(context, crop, columns, rows, known) {
  const { left, top, width, height } = crop;
  const stepX = width / columns;
  const stepY = height / rows;
  context.beginPath();
  for (let column = 1; column < columns; column += 1) {
    const x = left + column * stepX;
    context.moveTo(x, top);
    context.lineTo(x, top + height);
  }
  for (let row = 1; row < rows; row += 1) {
    const y = top + row * stepY;
    context.moveTo(left, y);
    context.lineTo(left + width, y);
  }
  context.lineWidth = 2;
  context.strokeStyle = '#101820a0';
  context.stroke();
  context.lineWidth = 0.8;
  context.strokeStyle = '#f9f9ffb0';
  context.stroke();
  context.strokeStyle = '#283746';
  context.strokeRect(left, top, width, height);

  context.fillStyle = '#182431';
  context.font = 'bold 15px monospace';
  context.textAlign = 'center';
  context.textBaseline = 'middle';
  for (let column = 0; column < columns; column += 1) {
    context.fillText(GRID_COLUMNS[column], left + (column + 0.5) * stepX, top / 2);
  }
  for (let row = 0; row < rows; row += 1) {
    context.fillText(String(row + 1), left / 2, top + (row + 0.5) * stepY);
  }

  for (const mark of known) {
    const x = left + mark.x * width;
    const y = top + mark.y * height;
    context.beginPath();
    context.arc(x, y, 4, 0, 2 * Math.PI);
    context.fillStyle = '#72f1ad';
    context.fill();
    context.strokeStyle = '#142517';
    context.stroke();
  }
}

function taskPrompt(pending, known, columns, rows) {
  const pointList = pending.map(point => point.id + ' (' + point.label + ')').join('、');
  const knownList = known.map(mark => `${mark.id} (${mark.x.toFixed(2)}, ${mark.y.toFixed(2)})`).join('、');
  return [
    '这是一张动画参考原片的局部截图。只找同一个人物身上的指定关节点。L、R 始终使用人物自己的左右。如果不能辨认人物归属或左右，填 unknown。',
    '先凭同一人的头、胸和骨盆连续性跟踪肢体。重叠后无法沿同一人的肢体连续追踪时填 unknown，已看出被挡住时填 occluded。',
    `只可使用以下 ID，每个最多一次，能判明时尽量逐项回复。${pointList || '本区域没有待建议的点。'}`,
    knownList ? `绿色小点是已确认的位置，仅供建立人物和方位关系。${knownList}` : '',
    '可见点填 visible，优先给 x 和 y 两个 0 至 1 的数字定位关节中心。原点为照片内网格左上角，向右、向下递增。',
    `如果只能用网格，列 A 到 ${GRID_COLUMNS[columns - 1]} 从画面左到右，行 1 到 ${rows} 从上到下。可见点只选 cell 或 x 和 y 其中一种。`,
    '被遮挡填 occluded，区域外填 outOfFrame，不确定填 unknown。这三种状态省略坐标与网格。不要猜未看清的位置。',
    `只回复 JSON 对象，唯一的键为 points，键值是数组。示例格式 ${JSON.stringify({ points: pending.length ? [{ id: pending[0].id, status: 'visible', cell: 'A1' }] : [] })}。示例格名和状态仅说明格式。`,
  ].filter(Boolean).join('\n');
}

function singlePointPrompt(point, columns, rows) {
  return [
    `只标一个点：${point.label}。左右以人物自身为准。`,
    `列 A 到 ${GRID_COLUMNS[columns - 1]} 从左到右，行 1 到 ${rows} 从上到下。`,
    '可见时只输出一个格名，由大写列字母紧接行号。遮挡输出 occluded，截图外输出 outOfFrame，不确定输出 unknown。',
  ].join('\n');
}

export async function createAlignmentTaskImage(image, { group, region, marks, pointId, actorMask,
  competingMasks, identityLabel, isolationImage, signal } = {}) {
  signal?.throwIfAborted();
  actorMask = normalizeActorMask(actorMask);
  competingMasks = normalizeCompetingMasks(competingMasks);
  if (region == null && actorMask) region = actorBounds(actorMask);
  region = cropRegion(region);
  if (actorMask && !actorIntersectsRegion(actorMask, region)) {
    throw new Error('当前局部没有圈选人物，请调整局部范围或人物圈选。');
  }
  const { pending, known } = taskPoints(group, marks, region, pointId, actorMask);
  const { drawable, size } = await loadRecognitionPhoto(image, isolationImage);
  signal?.throwIfAborted();
  const sw = size.width * region.width;
  const sh = size.height * region.height;
  if (sw < 8 || sh < 8) throw new Error('复核区域太小，请框选能看清的局部。');
  const scale = MAX_CROP_SIDE / Math.max(sw, sh);
  const width = Math.max(1, Math.round(sw * scale));
  const height = Math.max(1, Math.round(sh * scale));
  const columns = Math.max(1, Math.min(8, Math.floor(width / 34)));
  const rows = Math.max(1, Math.min(8, Math.floor(height / 34)));
  const left = 28;
  const top = 27;
  const canvas = document.createElement('canvas');
  canvas.width = width + left + 10;
  canvas.height = height + top + 10;
  const context = canvas.getContext('2d');
  if (!context) throw new Error('当前浏览器无法生成局部截图。');

  const view = { left,top,width,height };
  try {
    drawTaskPhoto(context,drawable,size,region,view,actorMask,isolationImage);
    drawGrid(context,view,columns,rows,known);
  } catch {
    throw new Error('无法读取这帧画面，请选用工作台内的本地原片。');
  }
  const prompt = pointId == null ? taskPrompt(pending, known, columns, rows) : singlePointPrompt(pending[0], columns, rows);
  const identity = identityCue(identityLabel);
  const isWhiteout = isolationImage ? await whiteoutCoverage(image, drawable, size) : undefined;
  signal?.throwIfAborted();
  return {
    image: encodeTask(canvas), region, rows, columns,
    expectedIds: pending.map(point => point.id),
    pointId, actorMask, competingMasks, ...(isWhiteout && { isWhiteout }),
    prompt: [prompt,
      identity && `当前目标的身份线索为「${identity}」。以画面能看到的归属为准。`,
      isolationImage ? '使用当前演员的白底隔离图。白色遮罩没有可用证据，只对保留的可见区域定位。'
        : actorMask && '只在保留的人物区域定位。中性灰色是遮罩，没有可用的图像信息。',
    ].filter(Boolean).join('\n'),
  };
}

export async function createAlignmentDiscoveryTask(image, { actorMask, identityLabel, isolationImage, signal } = {}) {
  signal?.throwIfAborted();
  actorMask = normalizeActorMask(actorMask);
  const region = cropRegion(actorMask ? actorBounds(actorMask) : null);
  const { drawable, size } = await loadRecognitionPhoto(image, isolationImage);
  signal?.throwIfAborted();
  const width = size.width * region.width;
  const height = size.height * region.height;
  if (width < 8 || height < 8) throw new Error('当前人物区域过小。');
  const scale = Math.min(1, 960 / Math.max(width, height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(width * scale);
  canvas.height = Math.round(height * scale);
  const context = canvas.getContext('2d');
  if (!context) throw new Error('当前浏览器无法生成识别画面。');
  drawTaskPhoto(context,drawable,size,region,{left:0,top:0,width:canvas.width,height:canvas.height},actorMask,isolationImage);
  const identity = identityCue(identityLabel);
  return {
    image: encodeTask(canvas), region,
    prompt: [
      isolationImage ? '这是当前演员的白底隔离图。白色罩住的区域没有可用证据，只报告保留下来的可见内容。'
        : actorMask ? '这是静态画面里的一个人选区。中性灰是遮罩。仅描述能归属于目标的证据。'
        : '清点整张静态画面中能用独立头部、躯干或服装线索区分的主要人物。依次检查左、中央、右及重叠边缘，即使只看见部分轮廓也不要把两个人合并。',
      identity && `当前目标线索为「${identity}」。以画面能看到的归属为准。`,
      '每位人物独立报告服装或色块、画面位置、可见的独立证据与遮挡归属。躯干轴从骨盆中心指向胸廓中心，判断画面偏左/偏右/近竖直；幅度为明显/轻微。躯干朝向另填正面/背面/侧面/斜侧。',
      '依据脚底与可见地面关系逐脚判断。只有能看见腿与脚的位置时才标抬腿或着地。画面左右与解剖左右分开，遮挡或无法确认填“不确定”。排除接触、腾空成因、冲量和运动轨迹。',
      `只返回 JSON 对象，peopleCount 是整数，actors 是等长数组。每人字段均为字符串：${DISCOVERY_FIELDS.join('、')}。side 指画面位置。`,
    ].filter(Boolean).join('\n'),
  };
}

export function parseAlignmentDiscovery(text) {
  let answer;
  try {
    answer = JSON.parse(unfence(text));
  } catch {
    throw new Error('模型未返回有效的人数和人物线索。');
  }
  const { peopleCount, actors } = answer ?? {};
  if (!Number.isInteger(peopleCount) || peopleCount < 0 || peopleCount > 12 || !Array.isArray(actors) ||
      actors.length !== peopleCount || actors.some(actor => !actor || Array.isArray(actor) ||
        typeof actor.identity !== 'string' || !actor.identity.trim())) {
    throw new Error('人数与可区分的人物清单不一致，需要复核。');
  }
  return { peopleCount, actors:actors.map(actor => Object.fromEntries(DISCOVERY_FIELDS.map(field => [field,
    typeof actor[field] === 'string' && actor[field].trim() ? actor[field].trim().slice(0, 400) : '不确定',
  ]))) };
}

export async function discoverAlignmentActors(settings, image, { actorMask, identityLabel, isolationImage, signal } = {}) {
  const task = await createAlignmentDiscoveryTask(image,{actorMask,identityLabel,isolationImage,signal});
  const result = await requestModelAdvice(settings,task.prompt,undefined,{signal,image:task.image,purpose:'alignment-discovery'});
  signal?.throwIfAborted();
  try {
    return {model:result.model,raw:result.text,...parseAlignmentDiscovery(result.text)};
  } catch (error) {
    throw Object.assign(error,{raw:result.text,model:result.model});
  }
}

function readSingleGrid(output) {
  const [firstLine, ...notes] = output.split(/\r?\n/);
  if (!CELL_PATTERN.test(firstLine)) return null;
  if (!notes.length) return firstLine;

  const explanation = notes.join('\n').normalize('NFKC');
  const cells = explanation.match(/(?<![A-Z0-9])[A-Z]{1,2}[ \t-]?\d+(?![A-Z0-9])/gi) ?? [];
  if (cells.some(cell => cell !== firstLine)) return null;
  if (/[{}\[\]]|\b[xy]["'`]?[ \t]*[:=]|[-+]?\d+(?:\.\d+)?\s*[,;、]\s*[-+]?\d/i.test(explanation)) return null;

  const visibility = explanation.replace(/(?:无|無|未|没有|沒有)(?:被)?遮[挡擋蔽]|\b(?:not occluded|no occlusion)\b/gi, '');
  return CONTRADICTORY_VISIBILITY.some(pattern => pattern.test(visibility)) ? null : firstLine;
}

function unfence(text) {
  if (typeof text !== 'string' || text.length > 12_000) throw new Error('模型未返回有效的点位 JSON。');
  const trimmed = text.trim();
  const fenced = /^```(?:json)?[ \t]*\r?\n([\s\S]+?)\r?\n```$/i.exec(trimmed);
  return (fenced?.[1] ?? trimmed).trim();
}

function readAnswer(text, pointId) {
  const output = unfence(text);
  if (pointId != null) {
    const cell = readSingleGrid(output);
    if (cell) return [{ id: pointId, status: 'visible', cell }];
    if (UNLOCATED_STATUSES.includes(output)) return [{ id: pointId, status: output }];
  }
  let answer;
  try {
    answer = JSON.parse(output);
  } catch {
    if (pointId != null) throw new Error('模型未返回有效的格名或单点 JSON。');
    throw new Error('模型未返回有效的点位 JSON。');
  }
  if (pointId != null) {
    if (!answer || typeof answer !== 'object' || Array.isArray(answer) || Object.hasOwn(answer, 'id')) {
      throw new Error('模型返回的单点 JSON 无效。');
    }
    return [{ ...answer, id: pointId }];
  }
  if (!answer || Object.keys(answer).length !== 1 || !Array.isArray(answer.points)) {
    throw new Error('模型返回缺少点位列表。');
  }
  return answer.points;
}

function modelPointCoordinates(point, columns, rows) {
  const hasXY = Object.hasOwn(point, 'x') || Object.hasOwn(point, 'y');
  const hasCell = Object.hasOwn(point, 'cell');
  if (point.status !== 'visible') {
    if (hasXY || hasCell) throw new Error(`模型为不可见点 ${point.id} 返回了位置。`);
    return {};
  }
  if (hasCell && !hasXY) {
    const match = typeof point.cell === 'string' && CELL_PATTERN.exec(point.cell);
    const column = match ? GRID_COLUMNS.indexOf(match[1]) : -1;
    const row = match ? Number(match[2]) - 1 : -1;
    if (column < 0 || column >= columns || row < 0 || row >= rows) {
      throw new Error(`模型返回的 ${point.id} 格名无效。`);
    }
    return { x: (column + 0.5) / columns, y: (row + 0.5) / rows, cell: point.cell };
  }
  if (hasCell || !normalized(point.x) || !normalized(point.y)) {
    throw new Error(`模型返回的 ${point.id} 坐标无效。`);
  }
  return { x: point.x, y: point.y };
}

export function parseAlignmentSuggestions(text, { expectedIds, region, columns, rows, pointId, actorMask, competingMasks, isWhiteout }) {
  region = cropRegion(region);
  actorMask = normalizeActorMask(actorMask);
  competingMasks = normalizeCompetingMasks(competingMasks);
  if (!Array.isArray(expectedIds) || !expectedIds.every(id => POINT_IDS.has(id)) ||
      new Set(expectedIds).size !== expectedIds.length ||
      (pointId != null && (expectedIds.length !== 1 || expectedIds[0] !== pointId))) {
    throw new Error('当前复核任务的点位无效。');
  }
  if (![columns, rows].every(count => Number.isInteger(count) && count >= 1 && count <= 8)) {
    throw new Error('当前复核任务的网格无效。');
  }
  const remaining = new Set(expectedIds);
  const suggestions = [];
  const outsideMask = [];
  const ambiguous = [];
  const whiteout = [];
  for (const point of readAnswer(text, pointId)) {
    if (!point || typeof point !== 'object' || Array.isArray(point) || !remaining.delete(point.id)) {
      throw new Error('模型返回了不在本任务中的点位或重复点位。');
    }
    if ((point.status !== 'visible' && !UNLOCATED_STATUSES.includes(point.status)) ||
        !Object.keys(point).every(key => ['id', 'status', 'x', 'y', 'cell'].includes(key))) {
      throw new Error(`模型返回的 ${point.id} 状态或字段无效。`);
    }
    const position = modelPointCoordinates(point, columns, rows);
    if (point.status === 'visible') {
      position.x = region.x + position.x * region.width;
      position.y = region.y + position.y * region.height;
      if (actorMask && !actorContains(actorMask, position)) {
        outsideMask.push(point.id);
        suggestions.push({ id:point.id,status:'unknown',reason:'outside-actor' });
        continue;
      }
      if (isWhiteout?.(position)) {
        whiteout.push(point.id);
        suggestions.push({ id:point.id,status:'unknown',reason:'white-mask' });
        continue;
      }
      if (competingMasks.some(mask => actorContains(mask, position))) {
        ambiguous.push(point.id);
        suggestions.push({ id:point.id,status:'unknown',reason:'competing-actor' });
        continue;
      }
    }
    suggestions.push({ id: point.id, status: point.status, ...position });
  }
  return { suggestions, missing:[...remaining], ...(outsideMask.length ? { outsideMask } : {}),
    ...(ambiguous.length ? { ambiguous } : {}), ...(whiteout.length ? { whiteout } : {}) };
}

export async function suggestAlignment(settings, image, options = {}) {
  const { signal } = options;
  const task = await createAlignmentTaskImage(image, options);
  if (!task.expectedIds.length) return { model: null, suggestions: [], missing: [] };
  const result = await requestModelAdvice(settings, task.prompt, undefined, { signal, image: task.image, purpose: 'alignment' });
  signal?.throwIfAborted();
  try {
    return { model:result.model,raw:result.text,...parseAlignmentSuggestions(result.text, task) };
  } catch (error) {
    throw Object.assign(error,{raw:result.text,model:result.model});
  }
}
