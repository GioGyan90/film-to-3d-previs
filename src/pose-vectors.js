import { poseVectorNodes, chestFacing } from './pose-review.js';
import { readWristAlignment } from './joint-alignment.js';

export const DEFAULT_REFERENCE_VECTOR_SIZE = { width:720, height:322 };

const palette = { torso:'#8af5d5', left:'#a4d5ff', right:'#ffd18a', end:'#f6b1ec' };
const segments = [['pelvis','shoulderCenter','torso']];
const bridges = [['shoulderL','shoulderR'],['hipL','hipR']];
for (const [side, color] of [['L','left'],['R','right']]) {
  for (const [a,b] of [['shoulder','elbow'],['elbow','wrist'],['hip','knee'],['knee','ankle']]) {
    segments.push([a+side,b+side,color]);
  }
}

const origins=new Set(segments.flatMap(x=>x.slice(0,2)));

function fittedRect(width,height,aspect) {
  const w=Math.min(width,height*aspect), h=Math.min(height,width/aspect);
  return {x:(width-w)*.5,y:(height-h)*.5,w,h};
}

function prepare(canvas,width,height,rect) {
  const pixelRatio=Math.min(window.devicePixelRatio || 1,2);
  const w=Math.round(width*pixelRatio), h=Math.round(height*pixelRatio);
  if (canvas.width!==w || canvas.height!==h) {
    canvas.width=w;
    canvas.height=h;
  }
  canvas.hidden=false;
  const g=canvas.getContext('2d');
  g.setTransform(pixelRatio,0,0,pixelRatio,0,0);
  g.clearRect(0,0,width,height);
  g.save();
  g.beginPath();
  g.rect(rect.x,rect.y,rect.w,rect.h);
  g.clip();
  g.fillStyle='rgba(12,18,26,.36)';
  g.fillRect(rect.x,rect.y,rect.w,rect.h);
  g.lineCap='round';
  g.lineJoin='round';
  return g;
}

function arrow(g,a,b,color,width,dashed=false) {
  if (!a || !b) return;
  const dx=b.x-a.x,dy=b.y-a.y,len=Math.hypot(dx,dy);
  const halo='#121820';
  if (len<7) {
    // When the projected direction collapses, preserve the sign of its depth.
    const delta=b.depth-a.depth;
    if (Math.abs(delta)<.014) return;
    g.beginPath();
    g.arc(a.x,a.y,4.8,0,Math.PI*2);
    g.fillStyle=halo;
    g.fill();
    g.strokeStyle=color;
    g.lineWidth=1.3;
    g.stroke();
    if (delta<0) {
      g.beginPath();
      g.arc(a.x,a.y,1.65,0,Math.PI*2);
      g.fillStyle=color;
      g.fill();
    } else {
      g.beginPath();
      g.moveTo(a.x-1.6,a.y-1.6);
      g.lineTo(a.x+1.6,a.y+1.6);
      g.moveTo(a.x-1.6,a.y+1.6);
      g.lineTo(a.x+1.6,a.y-1.6);
      g.stroke();
    }
    return;
  }
  const ux=dx/len,uy=dy/len;
  const tip=Math.min(11,Math.max(4,len*.28));
  const bx=b.x-ux*tip,by=b.y-uy*tip;
  g.setLineDash(dashed?[4,4]:[]);
  g.beginPath();
  g.moveTo(a.x,a.y);
  g.lineTo(bx,by);
  g.strokeStyle=halo;
  g.lineWidth=width+2.6;
  g.stroke();
  g.strokeStyle=color;
  g.lineWidth=width;
  g.stroke();
  g.setLineDash([]);
  g.beginPath();
  g.moveTo(b.x,b.y);
  g.lineTo(bx+uy*tip*.46,by-ux*tip*.46);
  g.lineTo(bx-uy*tip*.46,by+ux*tip*.46);
  g.closePath();
  g.fillStyle=color;
  g.strokeStyle=halo;
  g.lineWidth=1.6;
  g.stroke();
  g.fill();
}

function drawSkeleton(g,nodes,width) {
  for (const [start,end] of bridges) {
    const a=nodes[start],b=nodes[end];
    if (!a || !b) continue;
    g.beginPath();
    g.moveTo(a.x,a.y);
    g.lineTo(b.x,b.y);
    g.strokeStyle='#c8d4e4';
    g.lineWidth=1.15;
    g.stroke();
  }
  for (const [start,end,color] of segments) {
    arrow(g,nodes[start],nodes[end],palette[color],color==='torso'?width+1:width);
  }
  for (const name of origins) {
    const p=nodes[name];
    if (!p) continue;
    g.beginPath();
    g.arc(p.x,p.y,name==='pelvis'?3.4:2.4,0,Math.PI*2);
    g.fillStyle='#192330';
    g.strokeStyle='#eef4f7';
    g.lineWidth=1.25;
    g.fill();
    g.stroke();
  }
}

function cameraPoint(vector, camera, rect) {
  if (!vector) return null;
  const point=vector.clone().applyMatrix4(camera.matrixWorldInverse);
  const depth=-point.z;
  if (depth<=camera.near) return null;
  point.applyMatrix4(camera.projectionMatrix);
  return {x:rect.x+(point.x+1)*rect.w*.5,y:rect.y+(1-point.y)*rect.h*.5,depth};
}

export function drawPoseVectors(canvas,legend,enabled,width,height,mode,camera,rigs,selected) {
  canvas.hidden=!enabled;
  legend.hidden=!enabled;
  if (!enabled) return;
  const rect=mode==='shot'?fittedRect(width,height,camera.aspect):{x:0,y:0,w:width,h:height};
  const g=prepare(canvas,width,height,rect);
  const order=Object.keys(rigs).sort((a,b)=>Number(a===selected)-Number(b===selected));
  for (const role of order) {
    const rig=rigs[role],nodes=poseVectorNodes(rig);
    const project=p=>cameraPoint(p,camera,rect);
    const projected=Object.fromEntries(Object.entries(nodes).map(([name,p])=>[name,project(p)]));
    g.globalAlpha=role===selected?1:.64;
    drawSkeleton(g,projected,role===selected?2.55:1.75);
    const chest=nodes.pelvis && nodes.shoulderCenter ? nodes.pelvis.clone().lerp(nodes.shoulderCenter,.75) : null;
    const front=chest && chestFacing(rig);
    if (front) {
      arrow(g,project(chest),project(chest.clone().addScaledVector(front,.22*rig.size)),palette.end,1.9,true);
    }
    for (const side of ['L','R']) {
      const wrist=nodes['wrist'+side], hand=readWristAlignment(rig,side);
      if (wrist && hand) {
        const finger=wrist.clone().addScaledVector(hand.fingers,.13*rig.size);
        const palm=wrist.clone().addScaledVector(hand.fingers,.054*rig.size);
        arrow(g,project(wrist),project(finger),palette.end,1.65,true);
        arrow(g,project(palm),project(palm.clone().addScaledVector(hand.palm,.115*rig.size)),palette.end,1.9,true);
      }
      const [heel,toe]=rig.supportPoints('foot'+side);
      arrow(g,project(heel),project(toe),palette.end,1.9,true);
    }
  }
  g.restore();
}

export function drawReferenceVectors(canvas,indicator,data,frame,selected,size = DEFAULT_REFERENCE_VECTOR_SIZE) {
  canvas.hidden=!data;
  indicator.hidden=!data;
  if (!data) return;
  const {clientWidth:width,clientHeight:height}=canvas.parentElement;
  if (!width || !height) return;
  const rect=fittedRect(width,height,size.width/size.height);
  const g=prepare(canvas,width,height,rect);
  const order=Object.keys(data).sort((a,b)=>Number(a===selected)-Number(b===selected));
  for (const role of order) {
    g.globalAlpha=role===selected?1:.65;
    const nodes=Object.fromEntries(Object.entries(data[role]).map(([id,[x,y,depth]])=>[
      id,{ x:rect.x+x*rect.w/size.width,y:rect.y+y*rect.h/size.height,depth },
    ]));
    drawSkeleton(g,nodes,role===selected?2.25:1.6);
    for (const side of ['L','R']) {
      arrow(g,nodes['wrist'+side],nodes['fingertip'+side],palette.end,1.65,true);
    }
  }
  g.restore();
  const label='原片骨点向量 · F'+String(frame).padStart(3,'0');
  if (indicator.textContent!==label) indicator.textContent=label;
}
