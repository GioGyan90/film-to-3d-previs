import poseFits from './form-fit-data.json' with { type: 'json' };

// Visual reference poses authored for the two Studio block-character rigs.
// The full-body globals are scene heights above a floor at Y=0 with +Z forward.
const definitions = [
  { id: 'fist', group: 'hand', label: '拳', scope: 'hand',
    description: '四指卷握，拇指扣在四指外侧，覆盖食指一侧。对照原图能看见完整的拇指外轮廓。' },
  { id: 'palm', group: 'hand', label: '掌', scope: 'hand',
    description: '四指伸展并拢，拇指内收。对照掌面、手背以及腕与前臂的连续方向。' },
  { id: 'bow', group: 'stance', label: '弓步', scope: 'full',
    description: '前后错开，前侧膝盖弯曲并朝向前足，后腿接近伸直。侧视核对前膝与前脚关系、双足的接地。' },
  { id: 'horse', group: 'stance', label: '马步', scope: 'full',
    description: '两脚横向分开，两侧髋膝对称下沉，大腿接近水平，脚尖微向外。正面检查对称，俯视检查膝脚方向。' },
  { id: 'leg-ready', group: 'leg', label: '准备与移重', scope: 'full', frame: 1,
    description: '侧身原图里前脚承重，另一腿留在身后，双手位于腰侧。' },
  { id: 'leg-raise', group: 'leg', label: '屈膝抬腿', scope: 'full', frame: 10,
    description: '工作腿的膝先上移，脚收在腿下；承重足保持原地。' },
  { id: 'leg-extend', group: 'leg', label: '伸展峰值', scope: 'full', frame: 16,
    description: '前伸的大腿和小腿近于一线，踝高接近髋高。侧视时核对躯干与支撑腿是否跟着变形。' },
  { id: 'leg-return', group: 'leg', label: '屈膝回收', scope: 'full', frame: 22,
    description: '沿伸展姿势回到屈膝轮廓。用教材提膝图做形状对照。' },
  { id: 'leg-finish', group: 'leg', label: '落脚回稳', scope: 'full', frame: 32,
    description: '另一脚重新落地，髋胸从单侧支撑回到稳定位置。' },
];

export const FORM_LIBRARY = Object.freeze(definitions.map(entry => Object.freeze(entry)));

function mirrorJoints(joints) {
  return Object.fromEntries(Object.entries(joints).map(([id, [x, y, z]]) => {
    const side = id.at(-1);
    const name = side === 'L' ? id.slice(0, -1) + 'R' : side === 'R' ? id.slice(0, -1) + 'L' : id;
    return [name, [x, -y, -z]];
  }));
}

function applyBodyFit(next, preset, side, display) {
  const mirrored = side !== preset.side;
  const sign = mirrored ? -1 : 1;
  const [x, y, z] = preset.attitude ?? [0,0,0];
  const [px, py, pz] = preset.position;
  next.position = [
    next.position[0] + (display ? px*sign : 0),
    py,
    next.position[2] + (display ? pz : 0),
  ];
  next.attitude = [x,y*sign,z*sign];
  next.joints = mirrored ? mirrorJoints(preset.joints) : structuredClone(preset.joints);
  const sided = values => mirrored ? {L:values.R,R:values.L} : {...values};
  next.fists = sided(preset.fists);
  next.thumbs = sided(preset.thumbs);
  delete next.forearmRoll;
  delete next.pins;
  return next;
}

export function legTransitionKey(pose,side){
  const preset = poseFits.legTransition;
  return {frame:preset.frame,pose:applyBodyFit(structuredClone(pose),preset,side,true)};
}

/**
 * Apply the library item to a copy of the input pose.
 * The display option sets the arm as well as the hand for a stand-alone comparison.
 * Full-body presets intentionally replace the pose including floor height.
 */
export function applyForm(pose, id, { side = 'L', display = false } = {}) {
  const form = FORM_LIBRARY.find(entry => entry.id === id);
  if (!form) throw new RangeError('未知体态');
  if (side !== 'L' && side !== 'R') throw new RangeError('无效的体态侧别');
  const next = structuredClone(pose);
  const preset = poseFits[id];
  if (form.scope === 'hand') {
    const {joints,fingers,thumb,forearmRoll} = preset.display;
    const mirrored = side !== preset.side;
    const arm = mirrored ? mirrorJoints(joints) : structuredClone(joints);
    const wrist = { ['hand'+side]:[2,0,0] };
    next.joints = {...next.joints,...(display ? arm : wrist)};
    next.fists = { L: 0, R: 0, ...next.fists, [side]: fingers };
    next.thumbs = { L: 0, R: 0, ...next.thumbs, [side]: thumb };
    if (display) next.forearmRoll = {L:0,R:0,...next.forearmRoll,[side]:mirrored?-forearmRoll:forearmRoll};
    return next;
  }
  return applyBodyFit(next,preset,side,display);
}
