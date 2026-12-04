export const EXPERIMENT_EVIDENCE = {
  'gang-previs-weight': [
    {
      frame: 81, role: 'blue', type: 'foot-depth', expected: 'L', certainty: 'visible', sourceFrames: [81],
      note: '近侧左腿向后伸展，远侧右腿在前屈膝。先用解剖侧别串起髋膝踝，再核对脚底深度。',
      points: [{ x: 0.90, y: 0.84, label: '左脚 · 近' }, { x: 0.31, y: 0.75, label: '右脚 · 远' }],
    },
    {
      frame: 81, role: 'blue', type: 'knee-depth', expected: 'L', certainty: 'visible', sourceFrames: [81],
      note: '近侧伸展腿的左膝应比远侧弯曲的右膝更接近镜头。',
      points: [{ x: 0.73, y: 0.66, label: '左膝 · 近' }, { x: 0.38, y: 0.65, label: '右膝 · 远' }],
    },
    {
      frame: 81, role: 'blue', type: 'support-R', expected: 'flat', certainty: 'inferred', sourceFrames: [81],
      note: '远侧屈膝腿在前承接体重，右鞋看起来贴住地面。足底遮挡和重心变化仍需看相邻帧。',
    },
    {
      frame: 81, role: 'blue', type: 'leg-spacing', expected: 'between', certainty: 'inferred', sourceFrames: [81],
      otherRole: 'actor-2', otherSide: 'R',
      note: '白衣角色的可见腿须与蓝方两腿一起核对。用同帧俯视检查双方在共用地面的落脚与空间净距。',
      points: [{ x: 0.20, y: 0.81, label: '白衣近腿落脚' }],
    },
    {
      frame: 81, role: 'blue', type: 'arm-height-L', expected: 'measured', certainty: 'inferred', sourceFrames: [80,81,83],
      note: '近侧左袖的肩约在画面 y=233，肘 254、腕 249（原片对照画幅高 640）。上臂从肩向前略降，前臂接近水平。腕点在袖口遮挡边缘，由前后帧辅助定位。',
      points: [
        { x:170/360,y:233/640,label:'shoulder' },
        { x:100/360,y:254/640,label:'elbow' },
        { x:43/360,y:249/640,label:'wrist' },
      ],
    },
    {
      frame: 81, role: 'blue', type: 'arm-height-R', expected: 'measured', certainty: 'unknown', sourceFrames: [80,81,83],
      note: '远侧右臂被两人的袖子遮住。抬高的白色袖线属于白衣人。',
    },
    {
      frame: 300, role: 'blue', type: 'chest-facing', expected: 'left', certainty: 'inferred', sourceFrames: [300, 301],
      note: 'F301 露出的前襟佐证胸面朝画面左。精确深度仍有推定。',
      points: [{ x: 0.47, y: 0.34, label: '胸廓' }],
    },
    {
      frame: 300, role: 'blue', type: 'head-facing', expected: 'left-down', certainty: 'inferred', sourceFrames: [300, 301],
      note: '高抬的左臂遮住了部分脸。F301 的脸部支持头朝画面左下。',
      points: [{ x: 0.40, y: 0.27, label: '头' }],
    },
    {
      frame: 300, role: 'blue', type: 'occluded-limb', expected: 'review', certainty: 'unknown', sourceFrames: [300, 301],
      note: '远侧右臂被遮挡。右肘、腕的精确位置和深度待核。',
    },
  ],
};
