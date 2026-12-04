const facingValues = { left: '画面左', right: '画面右', toward: '向镜头', away: '背向镜头' };
const supportValues = { flat: '跟尖近地', toe: '前掌近地', heel: '脚跟近地', air: '足底离地' };

export const EVIDENCE_TYPES = {
  'chest-facing': '胸面朝向',
  'pelvis-facing': '骨盆朝向',
  'head-facing': '头面朝向',
  'arm-height-L': '左臂肩肘腕高度',
  'arm-height-R': '右臂肩肘腕高度',
  'near-side': '近侧肩',
  'knee-depth': '双膝近远',
  'foot-depth': '双脚近远',
  'support-L': '左脚接地',
  'support-R': '右脚接地',
  'leg-spacing': '两人脚位关系',
  'occluded-limb': '遮挡肢段',
};

export const EVIDENCE_VALUES = {
  'chest-facing': facingValues,
  'pelvis-facing': facingValues,
  'head-facing': { ...facingValues, 'left-down': '画面左下', 'right-down': '画面右下' },
  'arm-height-L': { measured: '按原片肩肘腕实测' },
  'arm-height-R': { measured: '按原片肩肘腕实测' },
  'near-side': { L: '左侧近', R: '右侧近' },
  'knee-depth': { L: '左膝近', R: '右膝近' },
  'foot-depth': { L: '左脚近', R: '右脚近' },
  'support-L': supportValues,
  'support-R': supportValues,
  'leg-spacing': { between: '对方可见腿在两腿之间', separate: '两人双腿错开' },
  'occluded-limb': { review: '邻帧或人工复核' },
};
