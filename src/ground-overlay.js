import { footSupportFromMarkers } from './reference-evidence.js';

const actorColors = ['#a4d5ff', '#ffd18a', '#b1efd3', '#f7beeb'];
const footLabels = { L: '左脚', R: '右脚' };
const soleLabels = {
  flat: '跟尖近地', toe: '趾端近地', heel: '跟端近地', air: '足底离地',
  'sole-low': '足底低于地面', unknown: '接地待核',
};

function line(context, points, color, size, dashed = false) {
  context.beginPath();
  context.moveTo(points[0].x, points[0].y);
  for (const point of points.slice(1)) context.lineTo(point.x, point.y);
  context.strokeStyle = color;
  context.lineWidth = size;
  context.setLineDash(dashed ? [4, 4] : []);
  context.stroke();
  context.setLineDash([]);
}

function dot(context, point, size, color) {
  context.beginPath();
  context.arc(point.x, point.y, size, 0, Math.PI * 2);
  context.fillStyle = color;
  context.fill();
  context.strokeStyle = '#16212b';
  context.lineWidth = 1.4;
  context.stroke();
}

function drawFoot(context, heel, toe, color, highlighted, state) {
  const angle = Math.atan2(toe.y - heel.y, toe.x - heel.x);
  const offset = (along, across) => ({
    x: toe.x - along * Math.cos(angle) - across * Math.sin(angle),
    y: toe.y - along * Math.sin(angle) + across * Math.cos(angle),
  });
  const dashed = state === 'air' || state === 'unknown';
  line(context, [heel, toe], '#16212b', highlighted ? 8 : 5, dashed);
  line(context, [heel, toe], color, highlighted ? 4 : 2.5, dashed);
  dot(context, heel, highlighted ? 5 : 3.8, color);
  if (Math.hypot(toe.x - heel.x, toe.y - heel.y) > 5) {
    line(context, [offset(5, 3.5), toe, offset(5, -3.5)], color, highlighted ? 3 : 2);
  }
}

function drawStance(context, feet, hip, color) {
  if (feet.length === 2) {
    line(context, feet.map(foot => foot.center), '#16212b', 3.5, true);
    line(context, feet.map(foot => foot.center), color, 1.15, true);
    const contactCenters = feet.map(({ heel, toe, state, center }) =>
      ({ flat:center, heel, toe })[state]);
    if (contactCenters.every(Boolean)) {
      line(context, contactCenters, '#16212b', 4);
      line(context, contactCenters, color, 1.65);
    }
  }
  if (!hip) return;
  const size = 5;
  const diamond = [
    {x:hip.x,y:hip.y-size}, {x:hip.x+size,y:hip.y},
    {x:hip.x,y:hip.y+size}, {x:hip.x-size,y:hip.y}, {x:hip.x,y:hip.y-size},
  ];
  line(context, diamond, '#16212b', 4.5);
  line(context, diamond, color, 1.5);
}

function callout(context, marker, occupied, width, height) {
  const { center, color, name, side, state, world, highlighted } = marker;
  const title = name + ' · ' + footLabels[side];
  const position = 'X ' + world.x.toFixed(2) + '  Z ' + world.z.toFixed(2) + ' m';
  const detail = soleLabels[state] + ' · ' + position;
  const size = Math.min(width - 14, Math.max(context.measureText(title).width, context.measureText(detail).width) + 14);
  const rows = 33;
  const clamp = (value, min, max) => Math.max(min, Math.min(value, max));
  const choices = [[11, -rows-8], [-size-11, -rows-8], [11, 9], [-size-11, 9], [11, 43], [-size-11, 43]];
  const candidates = choices.map(([dx, dy]) => ({
    x:clamp(center.x + dx, 6, Math.max(6, width - size - 6)),
    y:clamp(center.y + dy, 38, Math.max(38, height - rows - 6)),
  }));
  const {x,y} = candidates.find(box => occupied.every(previous =>
    box.x >= previous.x + previous.w + 3 || previous.x >= box.x + size + 3 ||
    box.y >= previous.y + rows + 3 || previous.y >= box.y + rows + 3)) ?? candidates[0];
  occupied.push({x,y,w:size});
  line(context, [center, {x:clamp(center.x,x,x+size),y:clamp(center.y,y,y+rows)}], color, 1);
  context.fillStyle = '#17212cf2';
  context.fillRect(x,y,size,rows);
  context.strokeStyle = color;
  context.lineWidth = highlighted ? 2 : 1;
  context.strokeRect(x,y,size,rows);
  context.fillStyle = color;
  context.fillText(title,x+7,y+11,size-14);
  context.fillStyle = '#edf1f8';
  context.fillText(detail,x+7,y+25,size-14);
}

export function makeGroundOverlay(container, floorY) {
  const layer = document.createElement('canvas');
  layer.id = 'ground-review-overlay';
  layer.hidden = true;
  layer.setAttribute('aria-hidden', 'true');
  Object.assign(layer.style, { position:'absolute', inset:'0', width:'100%', height:'100%',
    pointerEvents:'none', display:'none', zIndex:'2' });
  container.append(layer);
  const context = layer.getContext('2d');
  return function drawGroundOverlay(review, width, height, camera, rigs) {
    const active = Boolean(context && review && width > 40 && height > 80);
    layer.hidden = !active;
    layer.style.display = active ? 'block' : 'none';
    if (!active) return;
    const scale = Math.min(window.devicePixelRatio || 1, 2);
    const w = Math.round(width * scale), h = Math.round(height * scale);
    if (w !== layer.width || h !== layer.height) {
      layer.width = w;
      layer.height = h;
    }
    context.setTransform(scale, 0, 0, scale, 0, 0);
    context.clearRect(0, 0, width, height);
    context.font = '11px "Microsoft YaHei UI", "Segoe UI", sans-serif';
    context.textBaseline = 'middle';
    context.lineCap = 'round';
    context.lineJoin = 'round';
    const project = (point) => {
      const q = point.clone().setY(floorY).project(camera);
      return { x:(q.x + 1) * width / 2, y:(1 - q.y) * height / 2 };
    };
    const markers = [];
    for (const [index,role] of [...new Set(review.roles ?? [])].entries()) {
      const rig = rigs[role];
      if (!rig) continue;
      const color = actorColors[index % actorColors.length];
      const name = review.names?.[role] ?? (role === 'blue' ? '蓝方' : role === 'red' ? '红方' : role);
      const feet = [];
      for (const side of ['L','R']) {
        const [heel,toe] = rig.supportPoints('foot' + side);
        if (!heel || !toe) continue;
        const { state } = footSupportFromMarkers(heel, toe, floorY);
        const world = heel.clone().lerp(toe,.5);
        const center = project(world);
        const highlighted = review.highlight?.role === role && (!review.highlight.side || review.highlight.side === side);
        feet.push({ heel:project(heel), toe:project(toe), center, color, name, side, state, world, highlighted });
      }
      const pelvis = rig.point('pelvis');
      drawStance(context, feet, pelvis && project(pelvis), color);
      for (const foot of feet) {
        drawFoot(context, foot.heel, foot.toe, color, foot.highlighted, foot.state);
        const {x,y} = foot.center;
        if (x >= 0 && x <= width && y >= 0 && y <= height) markers.push(foot);
      }
    }
    const occupied = [];
    for (const marker of markers) callout(context, marker, occupied, width, height);
    const legend = ['◇ 骨盆投影 · 虚线站距 · 实线估测支撑', '足底两点估测 · 地面网格每格 0.5 m'];
    const legendWidth = Math.min(width - 16, Math.max(...legend.map(text => context.measureText(text).width)) + 16);
    context.fillStyle = '#17212cf2';
    context.fillRect(width - legendWidth - 8, 8, legendWidth, 30);
    context.fillStyle = '#edf1f8';
    legend.forEach((text,index) => context.fillText(text, width - legendWidth, 16+14*index, legendWidth - 16));
  };
}
