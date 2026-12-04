# Film-to-3D Previs｜参考影片三维预演

Film-to-3D Previs 用于把参考影片片段重建为可编辑的三维预演。先从原片拆解人物站位、动作起止、空间关系和镜头调度，再用红蓝白模在同一场景中排演。可在成片机位核对构图和节奏，也可切到侧视或俯视检查支撑脚、关节方向和人物间距。完成后可保存工程，并通过命令行导出固定帧数的 MP4 预演。工作台在本地浏览器运行，用 Three.js 渲染，参考视频直接从本机读取。

Agent-assisted 3D previs for reconstructing character staging, motion, and camera work from reference footage.

## 安装和运行

**使用离线包。** 下载 [v0.2.0 构建包](https://raw.githubusercontent.com/GioGyan90/film-to-3d-previs/build-v0.2.0/film-to-3d-previs-v0.2.0.zip)（[SHA-256](https://raw.githubusercontent.com/GioGyan90/film-to-3d-previs/build-v0.2.0/film-to-3d-previs-v0.2.0.zip.sha256)）。解压后用 Chrome 或 Edge 打开 `dist/index.html`，即可离线编辑和导出。ZIP 同时包含源码、使用文档和原创双人排演示例。

**从源码运行。** 安装 Node.js 22 或更新版本，然后克隆仓库并启动工作台。

~~~sh
git clone https://github.com/GioGyan90/film-to-3d-previs.git
cd film-to-3d-previs
npm ci
npm run build
npm start
~~~

在 Chrome 或 Edge 打开 [本地工作台](http://127.0.0.1:4173/)。也可以直接打开构建好的 `dist/index.html`，角色资源已嵌入页面。Windows PowerShell 如果拦截 `npm.ps1`，可把命令中的 `npm` 写成 `npm.cmd`。

打开后可播放默认站位演示。点「打开项目」并选择 [双人排演样片](examples/staging-demo.studio.json)，可查看一个 4 秒的原创无接触排演，包含承重变化、定势和两次切镜。 [样片 MP4](examples/staging-demo.mp4)

## 工作台操作

1. **对齐原片。** 新建或打开工程，点击「打开视频」，核对原片帧率和起始帧。需要继承片长时点击「使用原片长度」。时间轴支持逐帧、拖动和播放。
2. **先摆人物和机位。** 先定地面、支撑脚、两人站距和朝向。用人物面板设置骨盆、胸廓和四肢的关键姿态。用机位面板调整镜头位置、目标和视角，再写入机位关键帧和切点。正面、侧面、俯视和自由视角都观察同一场景。
3. **细化关节和手型。** 用「肘膝对齐点」核对弯曲平面，用「面向标识」区分肢段正反、掌背与拇指侧。握拳、拇指内收和前臂绕轴可分别调节。需要保持脚位时锁定支撑脚；动作停住时可选「保持到下一个关键帧」。
4. **对照与检查。** 成片模式可开「原片叠显」，在同一裁切范围看轮廓和站位。「空间向量」显示骨段、掌面、身体和脚尖的方向。在「检查」面板标记接触、留空间距及手臂归位，做全段扫描，并在关键时刻检查变形网格。扫描结果用于定位问题，接点和遮挡还要结合侧视、俯视及正常速度复核。
5. **保存和导出。** 「保存项目」生成可编辑的 `.studio.json`。工程记录参考片名与对帧信息，重开时可重新选择原片。「导出预演」按成片机位录制，格式随浏览器支持情况而定。需要固定帧数的 MP4 时使用命令行渲染。

### 人物控制

- 开启「拖动模型」后，可拖动大臂或大腿中段，从肩或髋带动整段肢体。腕踝用于定位末端，肘膝用于调整弯曲平面。按 Shift 限制屏幕轴，Esc 取消本次拖动。
- 胸廓、腰腹和臀位分别可调。在「人物 → 臀位」设置胯部位置和 80%–140% 的胯宽，面板显示两髋关节中心距。选中左或右大腿可调轴向旋转，也可使用「大腿正面对镜头」。
- 人物面板的左右脚细节包含脚踝、脚掌、脚跟和脚趾组。支撑脚锁定及分段操作可配合侧视和俯视复核。

## 对姿标定和模型提示

暂停在目标帧，打开「对姿标定」，导入静帧或截取当前视频帧。同框多人逐人圈选、锁定身份，并按角色自身左右标点。也可导入位置和尺寸与原图一致的白底隔离图供模型复查。遮挡与不确定点单独登记。启用本帧动作定义后，可分别核对支撑、主要肢体和躯干方向。检查「拟合预览」后，按角色「应用到当前帧」。

模型给出人选、姿态线索和局部标点建议。操作者对照原画确认，单图中暂不可确定的空间深度和时间过程保留待核。通过 `npm start` 启动的本地工作台可连接 Ollama 或支持 `chat/completions` 的兼容接口。附图请求需要所选模型支持图像输入。

## Blender 导出

「导出 Blender」保存 `.glb`，可用 Blender 的「文件 → 导入 → glTF 2.0」打开。需要在 `.blend` 中恢复原工程的帧率、镜头切换与焦距动画时，从源码目录运行下面的命令。命令使用本机已安装的 Blender。

~~~sh
blender --background --factory-startup --python-exit-code 1 --python tools/import_blender_project.py -- scene.glb scene.blend
~~~

角色、道具、机位、已求值的脚锁定和髋部控制随动画烘焙。继续编辑原片对照、标注和约束时，打开原 `.studio.json`。

## 复核与交付

从磁盘重开交付工程，按实际成片机位和固定辅助机位复核。混源素材逐镜记录原始帧号及呈现时间戳（PTS），并分别记录媒体装配、镜内表演、编辑工程采纳的状态。交付清单为每个文件登记相对路径、SHA-256、用途和适用镜段。见[姿态复核与交付流程](docs/pose-review-workflow.md)。

## 用智能体调用

支持终端的智能体可以直接使用仓库里的命令。命令输出为 JSON，可以读回智能体继续判断。工作台和 CLI 共用工程格式、关节绑定和几何检查逻辑。

~~~sh
npm run --silent studio -- schema
npm run --silent studio -- validate examples/staging-demo.studio.json
npm run --silent studio -- inspect examples/staging-demo.studio.json --frame 38
npm run --silent studio -- scan examples/staging-demo.studio.json --step 0.25
~~~

智能体可用 `src/timeline.js` 写入姿态、机位和切点，再生成可在工作台打开的工程。命令行 MP4 导出需要 FFmpeg 和可由 Playwright 启动的 Chromium 浏览器。 [智能体调用指南和完整示例](docs/agent-usage.md)

## 适用范围

原片的动作意图、关节遮挡和空间深度由操作者或智能体分析后给出。工具提供角色绑定、关键帧编辑、机位和几何核对，适合快速排演及比较。工程坐标以米为单位，帧号从 1 开始。

红蓝角色基于 Kenney Blocky Characters 改制。包内附有角色素材许可及依赖归属。 [第三方声明](THIRD_PARTY_NOTICES.md)

## 项目结构

- `src/` 包含工作台界面、动画时间轴和几何检查。
- `scripts/` 提供智能体调用的 CLI 和逐帧 MP4 渲染。
- `examples/` 包含一个原创样片及对应的可编辑工程。
- `tools/` 包含 Blender 工程转换脚本。
