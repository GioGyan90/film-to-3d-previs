# 3D Animation Studio 智能体协作

先阅读 [智能体调用指南](docs/agent-usage.md)，通过 `npm ci` 安装依赖。`npm run --silent studio -- schema` 可读取当前角色、关节和单位。

- 以 `.studio.json` 作为工程交付格式。写入姿态和切镜时复用 `src/timeline.js`，用 `validate` 确认可重开。
- 帧号从 1 开始。角色 ID 是 `blue` 与 `red`，后缀 `L`、`R` 是各自身体的左右。切换观察机位时延续人物的世界坐标和动作时间轴。
- 排演时先定支撑、骨盆、胸廓和机位，再核对肘膝、掌面、腕部和末端。按可见证据确定接触、留空及停顿。
- 用 `inspect` 读求值后的空间节点，用 `scan` 定位风险帧。重要区段要核对成片机位和至少一个观察机位，再用正常速度回放。
- 需要固定帧数的交付时用 `render` 输出 MP4。样片可从 `examples/staging-demo.studio.json` 开始。

