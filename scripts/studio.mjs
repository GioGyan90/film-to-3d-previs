import { readFile,writeFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { JOINTS,probeScene } from '../src/rig.js';
import { inspectMeshes } from '../src/mesh-check.js';
import { poseVectorSnapshot,reviewAxes } from '../src/pose-review.js';
import { directionIssues,readAlignmentState,readWristStates,reverseBends,wristWarnings } from '../src/joint-alignment.js';
import { createProject,validateProject,samplePose,sampleCamera,frameToSeconds,activeContacts } from '../src/timeline.js';
import { loadActors,roles } from './studio-assets.mjs';

const commands = {
  schema: {},
  init: { title:'string', fps:'string', frames:'string' },
  validate: {},
  inspect: { frame:'string', camera:'string' },
  scan: { step:'string' },
  render: { output:'string', width:'string', height:'string', browser:'string', ffmpeg:'string' },
};
const help = [
  'npm run --silent studio -- schema',
  'npm run --silent studio -- init project.studio.json [--title 项目名] [--fps 24] [--frames 72]',
  'npm run --silent studio -- validate project.studio.json',
  'npm run --silent studio -- inspect project.studio.json [--frame 1] [--camera 机位ID]',
  'npm run --silent studio -- scan project.studio.json [--step 0.25]',
  'npm run --silent studio -- render project.studio.json --output preview.mp4 [--width 1280 --height 720] [--browser 可执行文件] [--ffmpeg 可执行文件]',
].join('\n');

const jointNames = new Set(JOINTS.map(joint => joint.id));

function numeric(input, defaultValue, label, min, max, integer = false) {
  const value = input === undefined ? defaultValue : Number(input);
  if (!Number.isFinite(value) || value < min || value > max || (integer && !Number.isInteger(value))) {
    throw new Error(label + '应在 ' + min + ' 到 ' + max + ' 之间' + (integer ? '，且必须为整数' : ''));
  }
  return value;
}

function overview(project) {
  return {
    version:project.version, title:project.title, fps:project.fps, frameCount:project.frameCount,
    durationSeconds:project.frameCount/project.fps,
    actors:Object.fromEntries(roles.map(role => [role,{keyframes:project.actors[role].length}])),
    cameraIds:project.cameras.map(camera => camera.id), cameraCuts:project.cameraCuts,
    reference:project.reference,
  };
}

function applyFrame(rigs,project,frame) {
  return rigs.map(rig => {
    rig.apply(samplePose(project,rig.role,frame));
    rig.root.updateMatrixWorld(true);
    return rig;
  });
}

function collectFrameIssues(actors,project,frame) {
  const contacts = activeContacts(project,frame);
  const proxies = contacts.map(item => ({
    a:{actor:item.a.role,joint:item.a.joint}, b:{actor:item.b.role,joint:item.b.joint},
    mode:item.kind, tolerance:item.threshold, minimum:item.threshold,
  }));
  const issues = [
    ...probeScene(actors,{contacts:proxies}).map(issue => ({...issue, check:'proxy'})),
    ...inspectMeshes(actors,contacts).map(issue => ({...issue, check:'mesh'})),
  ];
  for (const rig of actors) {
    const alignment = readAlignmentState(rig);
    const add = (issue,type) => issues.push({
      check:'alignment', type, severity:'warning', actors:[rig.role], joint:issue.joint ?? issue.chain?.middle,
      message:issue.message ?? issue.chain?.label ?? issue.joint ?? type,
    });
    for (const issue of reverseBends(alignment)) add(issue,'reverse-bend');
    for (const issue of directionIssues(alignment)) add(issue,'direction');
    for (const issue of wristWarnings(rig,readWristStates(rig))) add(issue,'wrist');
  }
  return issues;
}

async function scan(project,step) {
  const rigs = await loadActors();
  const groups = new Map();
  let errors=0, warnings=0, samples=0;
  let frame=1;
  for (;;) {
    samples++;
    for (const issue of collectFrameIssues(applyFrame(rigs,project,frame),project,frame)) {
      if (issue.severity === 'error') errors++;
      else warnings++;
      const key = JSON.stringify([issue.check,issue.type,issue.actors,issue.parts,issue.joint,issue.eventId]);
      const group = groups.get(key);
      if (group) {
        group.lastFrame=frame;
        group.samples++;
      } else {
        groups.set(key,{...issue,firstFrame:frame,lastFrame:frame,samples:1});
      }
    }
    if (frame === project.frameCount) break;
    frame = Math.min(project.frameCount,1 + samples*step);
  }
  return { ...overview(project), step, samples, errors, warnings, findings:[...groups.values()] };
}

async function main() {
  const [command,...args] = process.argv.slice(2);
  if (!command || command === 'help' || command === '--help') {
    console.log(help);
    return;
  }
  if (!Object.hasOwn(commands,command)) throw new Error('未知命令 ' + command);
  const options = Object.fromEntries(Object.entries(commands[command]).map(([key,type]) => [key,{type}]));
  const { values,positionals } = parseArgs({args,options,allowPositionals:true});
  if (positionals.length !== (command === 'schema' ? 0 : 1)) throw new Error('请提供一个工程路径。使用 studio --help 查看用法。');
  if (command === 'schema') {
    return {
      format:'studio.json', version:1, frameOrigin:1, frameCountRange:[1,24000], fpsRange:[1,120],
      roles, axes:reviewAxes, modes:['linear','hold'], contactKinds:['touch','avoid'], joints:JOINTS,
    };
  }
  const [file] = positionals;
  if (command === 'init') {
    const project=createProject({
      title:values.title, fps:numeric(values.fps,24,'帧率',1,120),
      frameCount:numeric(values.frames,72,'帧数',1,24000,true),
    });
    await writeFile(file,JSON.stringify(project,null,2)+'\n',{flag:'wx'});
    return { file, ...overview(project) };
  }
  const project = validateProject((await readFile(file,'utf8')).replace(/^\uFEFF/,''));
  if (command === 'validate') {
    const unknownJoints = [...new Set(roles.flatMap(role => project.actors[role].flatMap(({pose}) =>
      Object.keys(pose.joints).filter(id => !jointNames.has(id)))))];
    return { valid:true, ...overview(project), unknownJoints };
  }
  if (command === 'inspect') {
    const frame=numeric(values.frame,1,'帧号',1,project.frameCount);
    const rigs=applyFrame(await loadActors(),project,frame);
    const camera=sampleCamera(project,frame,values.camera);
    const actors=Object.fromEntries(rigs.map(rig => [rig.role,{pose:rig.pose,...poseVectorSnapshot(rig)}]));
    return { frame, timeSeconds:frameToSeconds(project,frame), camera, actors };
  }
  if (command === 'scan') {
    const step = Number(values.step ?? .25);
    if (![.125,.25,.5,1,2,4].includes(step)) {
      throw new Error('扫描步长可用 0.125、0.25、0.5、1、2 或 4 帧');
    }
    return scan(project,step);
  }
  if (!values.output) throw new Error('render 需要 --output preview.mp4');
  const width=numeric(values.width,1280,'宽度',2,4096,true);
  const height=numeric(values.height,720,'高度',2,4096,true);
  if (width%2 || height%2) throw new Error('MP4 宽高应为偶数');
  const { renderProject } = await import('./render-video.mjs');
  await renderProject(project,{...values,width,height});
  return { output:values.output, width, height, ...overview(project) };
}

try {
  const result = await main();
  if (result !== undefined) console.log(JSON.stringify(result,null,2));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}

