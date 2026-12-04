# 用智能体调用 Film-to-3D Previs

支持终端或任务脚本的智能体可以通过本地命令和 JavaScript 操作工程。仓库使用 CLI 和工程文件作为调用入口。工作台用于回放、手动编辑及多机位核对。推荐交付可重新打开的 `.studio.json`、检查结果和成片机位预演。

命令行的 `inspect`、`scan` 和 `render` 支持内置的红蓝双角色。包含自定义演员或分段出入场的项目请使用工作台回放和导出。逐人标定、遮挡证据和媒体交接见 [对姿标定与逐镜验收](pose-review-workflow.md)。

## 命令行入口

在仓库根目录安装依赖后运行下面的命令。命令中带空格的路径请用引号包起来。

~~~sh
npm ci
npm run studio -- schema
npm run studio -- init shot.studio.json --title "双人排演" --fps 24 --frames 72
npm run studio -- validate shot.studio.json
npm run studio -- inspect shot.studio.json --frame 1
npm run studio -- inspect shot.studio.json --frame 24 --camera wide
npm run studio -- scan shot.studio.json --step 0.25
~~~

| 命令 | 用途 |
| --- | --- |
| `schema` | 查看当前项目格式、关节 ID 和局部角度范围 |
| `init` | 创建包含红蓝角色和默认机位的工程 |
| `validate` | 校验工程结构、关键帧和机位引用 |
| `inspect` | 读取指定时点的机位、世界关节点、躯干和肢段方向、掌面、握合与脚位。帧号可用小数。省略 `--camera` 时按成片切镜轨道选择机位 |
| `scan` | 按帧或子帧扫描碰撞代理、指定网格、反屈及腕部方向。`0.25` 表示每四分之一帧采样一次。问题按部位汇总，报告首次和末次出现帧 |
| `render` | 用成片机位生成 MP4 预演 |

智能体可把命令输出留作检查记录。`errors` 和 `warnings` 是各采样时点的问题计数。即使检出问题，扫描也会成功返回报告。无效输入或运行失败会返回非零退出码。使用 `npm run --silent studio -- inspect ...` 可省略 npm 的命令标题，方便下游程序读取结果。

命令行渲染需要带 `libx264` 的 FFmpeg，以及 Chromium 或 Edge。可运行 `npx playwright-core install chromium` 安装与项目依赖匹配的浏览器。机器已有浏览器时，可用 `--browser "/path/to/chrome"` 或环境变量 `STUDIO_BROWSER` 指定可执行文件。无法从 PATH 找到 FFmpeg 时，用 `--ffmpeg` 或 `STUDIO_FFMPEG` 指定。

在仓库根目录运行下面的命令即可导出样片。CLI 每帧求值成片机位，输出无声 MP4。默认画幅为 1280 × 720，竖屏可显式设置 `--width 1080 --height 1920`。若输出文件已存在，请换一个文件名。工作台的「导出预演」会根据浏览器支持的录制格式保存。

~~~sh
npm run --silent studio -- render examples/staging-demo.studio.json --output preview.mp4
~~~

## 工程与坐标

- 工程帧号从 1 开始。第 `n` 帧对应的时间为 `(n - 1) / fps` 秒，播放时长为 `frameCount / fps` 秒。用原片做对照时分别确认原片帧率和起始帧。
- 世界坐标用米。`+Y` 向上，地面为 `Y = 0`。角色零朝向面向 `+Z`，此时自身左侧为 `+X`。正方向的 `yaw` 绕 `+Y` 把人物前向从 `+Z` 转向 `+X`。
- `blue` 和 `red` 是角色 ID。`L` 和 `R` 始终指角色自身的左和右。`upperArmL`、`forearmL`、`handL` 分别对应左肩、肘、腕。`thighL`、`shinL`、`footL` 分别对应左髋、膝、踝。
- 姿态的 `position` 和机位的 `position`、`target` 均用世界坐标。`yaw` 和 `joints` 用度数，`joints` 的三项是局部旋转增量。`fists` 和 `thumbs` 分别控制手指握合和拇指内收，取值 0 至 1。`pins` 可记录 `footL` 或 `footR` 的世界空间锁定目标。
- `actors` 存人物关键帧。`cameras` 定义机位和运镜，`cameraCuts` 定义从哪一帧切换成片机位。第 1 帧需要有效机位。`contacts` 可标明两方部位应接触或留空的时间段，`recoveries` 可标明手臂归位、保持结束及下一关键帧。`props` 存放场景占位物和手部挂点。
- `linear` 在当前关键帧与下一个关键帧之间插值。`hold` 把当前姿态保持到下一关键帧开始。静止段可以用保持关键帧表达，过渡时另设起始帧和落位帧。

原片元数据保存在 `reference`，包括文件名、帧率和起始帧。工程重开后可通过「打开视频」重新选择本地素材。将截图上量出的坐标用于投影核对时，以原片左上角为原点，独立记录拍摄机位和被遮挡部位的推定。

需要脚本写入交接时，使用 `upsertContact(project, { kind, start, end, a, b, threshold })`。端点为 `{ role, joint }`，双方角色应不同。`kind` 可用 `touch` 或 `avoid`，`threshold` 以米为单位。

## 用 JavaScript 写姿态与切镜

把下列代码保存为仓库根目录的 `make-shot.mjs`，然后运行 `node make-shot.mjs`。示例用同一双人站位跨两个角度表现一个转头动作，保存后可以继续在工作台改姿态。

~~~js
import { writeFile } from 'node:fs/promises';
import {
  createProject, samplePose, upsertPose, upsertCameraCut, validateProject,
} from './src/timeline.js';

const project = createProject({ title: '双人转头', fps: 24, frameCount: 72 });
const rest = samplePose(project, 'blue', 1);
const look = { ...rest, joints: { ...rest.joints, head: [-3, -12, 0] } };

upsertPose(project, 'blue', 1, rest, 'hold');
upsertPose(project, 'blue', 18, rest, 'linear');
upsertPose(project, 'blue', 29, look, 'hold');
upsertCameraCut(project, 40, 'wide');

await writeFile(
  'turn-demo.studio.json',
  JSON.stringify(validateProject(project), null, 2) + '\n',
  { flag: 'wx' },
);
~~~

`samplePose` 支持小数帧。已有工程可先通过 `validateProject` 载入，再用 `upsertPose` 或 `upsertCameraKey` 修改选定轨道。写出文件前再校验一遍。让切镜承担当时应有的视角变化，并保留角色在世界坐标中的连续运动。

## 从参考片段到预演

1. **对齐素材。** 记录原片帧率、起始帧、切点、剪辑节奏及每镜的动机。明确双方角色身份和解剖左右。
2. **先解决全身与机位。** 先设地面、支撑脚、站距、骨盆、胸廓和镜头。按起势、承重转移、动作幅度峰值、接点或最近点、收势和停顿写关键帧。原片只在切镜时改变构图的地方，在机位轨道写切点。
3. **补局部方向。** 按肩—肘—腕和髋—膝—踝连成空间关节链。记录肘膝弯曲平面、掌面、拇指和脚尖朝向。手腕还要看相对前臂的角度。原片遮挡的点依据前后帧和持续承重推定。为辅助肢体明确保持、随动或归位。
4. **检查全段。** 运行 `validate` 和 `scan`。用 `inspect` 定位姿态。用浏览器打开展示机位和侧视、俯视，核对空间站位、腿的支撑和交接。扫描结果是离散时点的风险提示，重要接点应在相邻帧、子帧和精检中复核。以正常速度检查乱动，再逐帧定位根因。
5. **导出并核对。** 保存工作台工程，需要量化时使用「检查」里的「导出节点与节拍」。交付预演并核对首尾帧、片长和帧率。需要原片对照时让两侧按同一时钟回放。原片分析、动作语义与遮挡推定由操作者或智能体提供。

## 可复制的智能体指令

> 使用 Film-to-3D Previs 把本地参考片段排成红蓝白模预演。先确认原片帧率、总帧数和起始帧，按镜头记录动作意图、承重脚、站位、全身关键姿态和接触结果。使用仓库的命令和 `src/timeline.js` 生成 `shot.studio.json`，保存原有镜头和世界坐标关系。核对角色自身左右、肘膝弯曲平面、掌面拇指及辅助肢体的收势。执行结构校验和子帧扫描，并用成片及侧视或俯视回看高风险帧。修复穿插和多余晃动后导出 MP4。最后给出工程、视频、实测检查范围和仍需核对的帧号。

