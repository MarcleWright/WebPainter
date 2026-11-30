# Embedded Port v1 — 03A 实施边界

## PSD 导入 Native 的 Worker（2026-11-27）

固定包 `client.js` 的 `createPsdImportWorker()` 创建一个单任务 Worker。宿主在读取前核对 `PSD_IMPORT_MAX_INPUT_BYTES`（128 MiB），再按 `PSD_IMPORT_WORKER_VERSION` 转移 PSD 字节。成功回执包含 Native 1 字节、尺寸、Native ID、两个 SHA-256 和结构化兼容提示。宿主拥有 75 秒截止、取消、兼容确认与正式发布。

PSD v1 RGB8 只允许 RAW 或 PackBits RLE。预检校验每个分区、展开行、图层、蒙版和元数据。图层和用户蒙版稠密成本上限 160 MiB，Native tile 和输出各最多 80 MiB。画板面积最多 4096²、每边最多 8192，最多 16 个逻辑层和 8 层嵌套组。元数据最多 4 MiB、512 块，单个文字或描述符 1 MiB，文字累计 16000 项及令牌。TySh 描述符/EngineData 深度限 16，Txt2 限 24，字符串最多 64 KiB。

分层文件保留可编辑模型，合并区预检后省略。结构确认为无层的 RGB3 文件导入一个像素层，并发出对应提示。支持标准图层和组、普通像素及矢量蒙版、Curves、横排点文字及段落文字。参考线保留位置及方向，导入画板使用 Native 默认网格，源网格随兼容告知省略。普通背景允许四个可映射锁定位。已核验的 Photoshop 默认蒙版记录和矢量生成栅格缓存按各自合同处理。已知预览及来源元数据用分类提示告知，未获支持的渲染数据明确拒绝。导入采用原 mapper 的严格入口，独立 WebPainter 的 PSD 打开和编辑操作沿原入口。

## 已保存 Native 的 PSD 导出 Worker（2026-11-27）

固定包 `client.js` 的 `createSavedNativePsdWorker()` 创建一个专用 Worker。宿主读取已确认保存的 Native 1 快照，核对版本后转移独占输入缓冲，并发送 `SAVED_NATIVE_PSD_WORKER_VERSION`、`expectedNativeId` 和小写 SHA-256 `expectedSourceHash`。Worker 在解码前核对文件、哈希、身份和尺寸，在合成前按图层及蒙版的实际外接框累计稠密分配。Native 输入上限为 80 MiB，稠密图层及蒙版成本上限为 72 MiB，原尺寸合成成本另计，PSD 上限为 144 MiB。画板面积最多 4096²，总计 16 个图层，画板及外接框的每边最多 8192。宿主负责并发与 75 秒截止时间，在取消、超时及其他终态释放 Worker。

成功消息转移一份完整的 RGB8 PSD v1 字节，带原始尺寸、源 Native ID/SHA-256、输出 SHA-256 和结构化兼容提示。标准转移包含图层、组、受支持的蒙版、Curves、横排可编辑文字及形状层的自定义矢量路径。有效 live line 以相同的自定义路径输出并给出提示。独立文档路径（命名、工作或剪切路径）触发文档级兼容错误。像素蒙版支持已链接状态，非链接像素蒙版和超出支持范围的绘画内容返回具名图层错误。任何失败均为完整终态，原生快照保持不变。

Worker 使用既有 PSD exporter 与 Photoshop 后处理。已知尺寸的中间写入容量及最终 PSD 长度预算仅用于此路径。编辑器输出、组合端口和 Native 1 的调用方式沿用现有合同。

## 已保存 Native 的后台 PSD 文件编码（2026-11-28）

固定包 manifest 的 `savedNativePsdBackend` 声明版本 `1` 和 `saved-native-psd-node-v1.mjs`。该文件与其他资产一并核对字节数、SHA-256 和 `bundleHash`。宿主从已经验证的固定包读取入口，独占复制到任务目录，再核对实际启动文件。使用 Node 22+ 或经验证的打包 Electron Node 模式启动，其参数顺序为 `--input <绝对路径> --output <绝对路径> --native-id <Native ID> --source-sha256 <小写 SHA-256>`。编码器直接使用纯 CPU RGB8 路径和已保存的文字资料。

入口从同一有界读取取得哈希与解码字节。成功时独占创建并同步输出文件，stdout 发送一个版本化 JSON 行，包含 Native ID、源与 PSD SHA-256、画板尺寸、文件字节数及兼容提示。失败使用非零退出码及结构化错误回执。宿主保留临时文件所有权，等待进程退出、校验回执和落盘文件后交付，取消和超时时也等待进程退出再清理。任务进程、超时、并发和工作目录由宿主控制。

后台试验包络为 160 MiB 输入、160 MiB 累积稠密分配、25,165,824 像素、单边 8192、16 层、320 MiB 输出及 90 秒截止。这些数值用于后台验证。浏览器 Worker、C2 PNG 和 PSD 导入沿既有版本和预算提供。

## 平面图像调色（2026-11-30）

固定包 manifest 的 `flatImageAdjustments` 声明版本 `1` 和 `flat-image-adjustments-v1.mjs`。宿主以已校验的固定包路径导入同一 ESM 字节。模块导出 `FLAT_IMAGE_ADJUSTMENTS_VERSION`、`validateFlatImageAdjustments(adjustments)` 和 `applyFlatImageAdjustments(rgba, width, height, adjustments)`。校验入口抛出对宿主无关的参数错误。处理入口在全部校验完成后原地修改独占的连续 straight sRGB RGBA8，支持 `Uint8Array` 和 `Uint8ClampedArray` 非共享缓冲区视图及非零偏移。无效请求保留调用前的输入。

宽高均为 1 至 8192 整数，面积至多 20,000,000 像素，视图长度须恰为宽乘高乘四。配方数组允许零至三项，各类型至多一次。参数使用原 WP `curves`、`hueSaturation` 和 `colorBalance` 的字段。曲线坐标使用 0 至 255 的整数，X 严格递增。色相／饱和度保持 Colorize 关闭，分色的四个端点使用 0 至 359 度的整数，按单圈顺时针排列。色相调整量继续接受范围内的有限小数。依数组顺序应用现有 WP 算法，最后一次量化回八位。Alpha 和全透明像素的原字节保留。宿主拥有解码与 ICC、几何、启用状态、重放、预算调度及取消。这个入口独立于画板文档、DOM、编辑器及网络。

## 组合页面 Port 4 / Native 1 扩展（2026-11-18）

`mountPage` 在同一编辑器实例上提供组合页面附加能力 `NEW_DOCUMENT_PICKER_VERSION = 1`。空文档态用 `showNewDocumentPicker` 显示共用 WP 预设和受限像素尺寸，立即确认请求已受理，浏览器随后渲染窗口。用户确认或取消经一次性回调交给宿主。宿主负责其 Artifact 和投影。主动撤销 picker ID 后，旧回调失效。独立 WP 和旧 `mountFrame`／`mountDirect` 保持原入口。

组合页面 `requestClose` 成功后释放旧文档、输入捕获、图层渲染资源和临时界面，React root、通道和实例资源可供同一宿主继续使用。失败保留原文档和交互。宿主有权销毁实例，并应按 document binding/generation 约束业务请求。

固定 codec `createNativeFromRgba8` 接受受限整数尺寸与精确的 RGBA8 字节，创建首个像素图层，继续使用 Native 1。可选来源元数据用于描述导入历史。ADA 的部署包固定到 embedded `9b6aaf5`、bundle `01006e09…318f`，详见[画板任务](../../../WebPainter_main_native/doc/ai/tasks/2026-11-18_01_drawing-board-workflow-and-open-performance.md)。

## Historical source Port v4 / Native v1 (2026-11-16)

阶段B源码已实施，等待独立review，未构建或替换固定交付包。ADA现用port3包保持原来源；C必须成对升级port **4**，native **1** / policy **1** 不变。client握手、frame与RPC仅接受4，无busy或旧版本fallback。

`EditorState`必含`outputBusy`（唯一输出槽在途）、`checkpointReady`（工具/控件/输入事务允许稳定捕获，不包含输出竞争）、`hasUncommittedChanges`（草稿/控件buffer/未结束输入事务）。`dirty`仅表示history相对已确认点，不能单凭false显示全部保存。宿主同时检查checkpointReady/outputBusy，订阅state后重查保留的最新需求。

- 背景saveBackground/captureNative不结束工具；main共同owner同步重检、seal、绑定entry/revision并短COW捕获。worker准备/分批私有transfer/编码/host.save只占输出槽。捕获前race返回deferred，不清保存点、不报保存失败。真实resource/transform保护保持。
- 显式save/saveAndCapture等待transform authority、收尾Pen/text/Move并查共同稳定准入，未提交控件或未确认transform拒绝。生成/恢复/正式输出仍互斥。回执核对generation/binding/session及原输出reservation，只标原entry。有效原操作独占槽内编码/host失败可能已经写盘，因此保守markUnsaved；旧槽替换或binding失效的迟到成功/失败不能改新保存点、释放新槽或向新generation报错。
- native requestClose唯一离开owner先等原输出/transform、显式收尾，再同步绑定最终entry/revision与close edit token。dirty时host.confirm按钮固定`['Save','Cancel']`，仅整数0继续，无破坏性放弃。私有close捕获校验原保护token后保存最终native，成功移除session；失败/取消finally仅释放自己保护及close Promise。宿主不得先循环flush追赶活跃编辑。非native测试端仍复用main closeSession。
- mountFrame/Shadow只避让真实pointer/key/composition事务，删除永久focus忙判断；未提交值由main控件owner登记。末次up/keyup/compositionend/focusout后通知读取React提交结果；Space/修饰键持有不无限延期稳定文档。window blur清遗失输入集合但不结束工具草稿。原keyboardTarget/portalTarget作用域保持。
- native显式新增color.reset/swap、brush.size.decrease/increase、brush.hardness.decrease/increase六项，仍与宿主policy相交，未开放整个前缀。

自动证据与Pending见[无感保存任务§12](../ai/tasks/2026-11-16_03_nonblocking-autosave-and-editing.md#12-阶段b实施与验证2026-11-16)。真实生产iframe探针在B独立review通过并消费clean候选包后执行，本轮DOM fixture不替代该证据。

## Historical Port v3 / Native v1

2026-11-09 自动保存局部重做：正式宿主必须成对消费 port **3**，native **1** / policy **1** 不变。独立 main 不变，编码仍调用原 codec；不导入 ADA 业务。

- `saveBackground()` 返回 saved/deferred/failed；后台不调用 prepareMoveOutput，不结束活动指针、键盘、文字/IME或变换。state 含 busy/change，完整操作结束唤醒待存。`captureNative()` 在同一后台边界忙时明确 deferred；返回/生成通过前台入口显式稳定操作。
- 完整稳定操作捕获前使用原 history.seal，保存点不能被后续 merge 改写；旧回执仅确认原 immutable checkpoint。保留未跟踪 mutation 防御，允许已跟踪 Undo 回原点接收正确回执。
- 短 COW 后按每批最多1MiB/约3ms复制预算让出事件循环，将复制出的独占 tile 缓冲 transfer 给 worker；画布/历史原缓冲不转移。原 codec 在 worker 计算 native；保存/备份无 PNG，输出明确 transfer 所有权。保存中仍可编辑。
- 生成保留 native+全分辨率合成图的多消费者输出；独立返回预览 worker 输出最长边512、round/max(1)整数尺寸及 native sourceHash，宿主核对 hash/CAS。移除无消费者 published/capturePreview 路径和生产同步 fallback。worker 错误/超时为终态并释放。

源码/固定包及实测见[当前03D任务](../ai/tasks/2026-11-06_03D_ada-document-workflow.md)。v2/v1 以下均为原时点历史，不追认旧包测试，不代表独立review或Owner验收通过。

### Historical main integration lifecycle (2026-11-16, previous integration task)

Pen拥有者在松开指针后仍表示未完成草稿；state.busy和后台native/recovery准入同时检查Pen owner与transformPending，UI historyRev通知补齐草稿结束唤醒。后台入口不结束Pen/transform。显式save/saveAndCapture/composite输出先占用唯一output槽，等待原transform成功，再由原prepareMoveOutput结束Pen/Move/text；失败返回false或拒绝，未确认preview仍拒绝输出。捕获使用独立owner token，释放不恢复旧布尔保护。port/native/policy版本不变。

native上限有限接纳path.toSelection/addToSelection/subtractFromSelection，与layer.copyContext/工具入口一样交现有access准入；不以visible授予执行。WP没有Profile或renew入口，宿主同实例transport续期保持现有端口/会话及在途operation/checkpoint；真正Profile/epoch业务组合必须由ADA阶段C测试，WP测试不能替代。

## Historical Port v2 / Native v1

2026-11-06 03B后端口升级为 **2**，nativeVersion=**1**，下方v1为历史合同。`nativeVersion:1`宿主以native为事实保存，open解析同一通用codec；`captureNative`只捕获native+PNG+history checkpoint、不标clean；`saveAndCapture`从同一受保护快照输出两份内容，经host.save确认后核对代次/会话/entry才markSaved。`save`和核心关闭Save门复用该路径；失败保留dirty、关闭Cancel不移除会话。Resource可带recovered标记（打开后dirty）和通用source id/hash（内嵌像素/来源，不解释平台身份）。`addResource`经原CreateLayerCommand加图层/撤销，`exportPsd`经既有exporter独立输出，不移动保存点。

新`native.js`纯codec构建入口导出create/inspect/encode/decode，供宿主校验相同格式，无UI或业务依赖。格式及支持/拒绝范围见[Native v1](../engineering/NATIVE_FORMAT.md)。旧端口握手不能消费v2；新固定包须按manifest重验，不追认旧03C包。WP通用iframe和ADA自有组合页是独立传输适配，后者业务合同由ADA拥有，Direct仍仅实验。

2026-11-06。实现位于 `integration/embedded`，待独立 review；不是正式 ADA 保存合同。承载结论见 [03C](../ai/tasks/2026-11-06_03C_carrier-comparison.md)。

## 入口和所有权

`src/embedded/contract.ts` 仅含 DTO/type。`initializeEditor(host)` 管理一个活动编辑器，复用原 `Editor`、`DocumentSession`、History、`prepareMoveOutput`、`save` 和 `closeSession`。没有第二份像素或历史存储，不导入 ADA 包。初始化不导入独立 main，不安装 autosave、recovery scheduler、updater、退出或 launch-file handlers，也不激活 plugins。

03C 面板有限原型新增 client `mountPage(container, host)`：懒加载同一 UI/core，使用当前 document 的样式/键盘作用域，供宿主自有组合页面使用；`mountDirect` 仍使用 Shadow root。宿主负责同页面其他 UI 的输入隔离和生命周期。`mountPage` 不增加业务端口或改变 v1/native 版本，ADA 面板与受控生成合同完全在 ADA；验证及配套包见 [03C 补验](../ai/tasks/2026-11-06_03C_carrier-comparison.md#bottom-panel-bounded-prototype)。

| API/事件 | 语义 |
| --- | --- |
| `open(binding, resourceToken)` | 宿主异步读取受控资源；空编辑器才可打开。解析后再核对 generation，不将迟到内容加到新实例 |
| `save()` | 复用现有 PSD 保存保护；宿主确认成功后才移动保存点。此轮输出格式明确为 `psd-test`，不是 native |
| `captureComposite()` / `exportPng()` | 完成合法 Move/text 临时操作，保护目标并获取稳定快照，走既有 PNG exporter；捕获不标 clean，不发布平台资产 |
| `command()` | 只接受 undo / redo / layerViaCopy / transform，映射原命令；不接受任意 JS 或任意命令字符串 |
| `requestClose()` | 等待输出，取消未确认 Move，处理原 Save/Discard/Cancel；Cancel 保留实例和 dirty |
| `destroy()` | 有文档时拒绝。失效 generation，解除 session/font 监听，释放 tool 实例和宿主服务；UI wrapper 先卸载自有 React root |
| `dirty` / `error` | 非权威通知。dirty 观察者异常不阻断编辑；输出 Promise 拒绝保留 dirty，可重试 |

`Operation` 包含 generation、operationId 和 opaque binding；WP 不解释 Profile、Project、Artifact、权限或 revision。宿主完成这些业务校验。端口不携带 GPU 对象，绘画/拖动热路径不经端口。PNG/PSD 为现有 CPU 编码；iframe 当前通过 structured clone 复制二进制，没有宣称零拷贝。

`installPlatform` 是可逆的单活动实例 seam，独立默认仍为原 Electron/Browser Platform。关闭/保存保护沿用原 session；没有重做关闭队列。独立入口不依赖 embedded 模块。内核与 UI 的必要 seam 改动暂只在 integration 分支，main 没有被提交、修改或合并；不能整体反向合并。

## 首版工具核对与后续 native 清单

以下是从真实代码核对的首版规格输入，不是所有工具或 native 往返已验收。

| 范围 | 真实入口/数据 | 当前证据及范围 |
| --- | --- | --- |
| 画笔/橡皮、颜色和尺寸 | `paintTools.ts`、ToolPointer pressure | 实窗鼠标连续笔画通过；真实压感和手感未测 |
| 矩形/套索、Move | selectionTools / moveTool | 既有测试与本轮 4K 脚本；不是全部羽化/效果矩阵 |
| 钢笔转选区 | `DocPanels.tsx` Make Selection → `pathToSelection` | 源码核对。不是仅凭工具枚举；未做手工路径验收 |
| Ctrl+T | `edit.freeTransform` → `beginTransform`，由 session mode controller 处理 | 保留原路径；本轮未完成真实变换人工矩阵 |
| Layer via Copy | `layer.viaCopy` → `layerVia(false)`，读取选区 coverage | 宿主枚举指向该命令。Ctrl+J 仍绑定 `layer.duplicate`；WP-EDIT-001 未修，后续 03D 接线前另行处理 |
| 文字、基础蒙版、曲线等调整 | 原 text/LayerMask/adjustment 实现 | 保留现有本地能力；IME、缺字体和完整外观验收未覆盖 |

03B 的有限 native 恢复规格：

- 文档：稳定文档身份、名称、canvas 尺寸/分辨率/RGB8、profile 描述；schemaVersion 与平台 revision 分开。当前 `CelenneDocument.id` 是运行时生成，codec 要明确重建身份，不能将 readonly TS 字段当已完成稳定保存。
- 图层：稳定 ID、类型、树与顺序、名称、可见性、opacity、fillOpacity、blendMode、锁、位置；像素/手绘为 TiledRaster 内容，不保存 renderer/cache。
- 蒙版：enabled/linked、位置、density/feather、coverage；声明支持的模式并拒绝未知内容。
- 文字：TextData 的段落、runs、样式、字体标识/排版，以及外观所需内容；缺字体须明确。路径：SavedPath/VectorPath 的 knots、闭合及相关参数。
- 调整：首版实际开放的 adjustment discriminant 和全部对应参数；引用图片须有通用来源 token/hash 与必要内嵌像素，ADA 身份由宿主映射。
- parent 指针、runtime rev、选中/视口、命令历史、GPU、缓存、凭证不作为 native 事实。selection 是否持久化留 03B 明确；不能静默许诺恢复。
- 高位深/CMYK、smartObject、video、复杂效果/advanced blending、正式 3D 不进入此轮 native 承诺。当前试验 UI 仍用于观察原工具，并非首版发布 UI；03D 需按最终支持合同收口。03B 未实施，`nativeVersion=null`。

现行简单宿主能力门在 action registry 同时控制菜单/快捷键/command palette：禁独立 file/app 入口与设置/恢复动作，只保留宿主 save/close；宿主 command 为固定枚举。无文档时显示宿主打开提示，不显示独立 Welcome 文件入口。通过 Platform 的文件读取/写入不能回退到用户本地默认 I/O。

## 单例与资源清点

| 对象/副作用 | 处理 |
| --- | --- |
| Editor / UI store / actions / tools / mode controllers | 每 realm 一个；destroy 清 tool 实例、clipboard，恢复 actions/platform；不是多实例 SDK |
| App、CanvasView、Workspace 的键盘/窗口监听与 rAF/ResizeObserver | 由 React effect cleanup 解除；直接挂载键盘监听改用自有 surface，输入类型从 composedPath 识别 |
| 菜单和工具 flyout portal、CSS | A 用 shadow 内 portal 与 inline CSS；B 用自身 document 默认作用域 |
| 字体刷新 documentAdded / onEngineFonts / timer | installer 返回 disposer，destroy 解除；已加载字体和 CMS 模块可在同 realm 复用 |
| 数字不透明度延迟输入 | App cleanup 清 timer/buffer，避免作用于下一作品 |
| Viewport / GPU | 原 renderer cleanup；清失效诊断引用。A 的共享 GPU device/cache 是 realm 级缓存，未证明 destroy 后 GPU 驱动内存归零；B 删除 iframe 释放页面作用域，不声称独立 OS 进程或安全沙箱 |
| main 的 recovery/update/window/file/error handlers | embedded 不注册；独立 boot 保留 |

03A 阶段的 36 项检查和旧实窗范围见原任务记录；03C 本轮面板补验及保留回归另行记录，不混算旧证据。全工具、完全离线、Photoshop、Provider、Profile/CAS 均没有由此获得验收。

## Native Editing Admission (2026-11-09)

Port2/native1 additive host field `capabilityPolicy?: {version:1,entries:Record<string,{visible:boolean,enabled:boolean}>}`. Native sessions intersect each request with the WP native editing ceiling; ADA owns its product overrides. `NATIVE_CAPABILITIES.policyVersion===1` identifies the contract. Visibility does not grant or revoke execution; enabled also requires native support and the existing document-state gate. Invalid policy shapes/entries reject initialization before claiming the editor.

The finite local entries cover action/tool/panel/dialog/feature/paint/fill/adjustment/properties. Menus (including Window custom panel entries), palette, keymap, tool selection, popup controls, direct panels/dialogs and restored workspace tabs share admission. Raster gradient remains supported; stored gradient/pattern fills, channels/slices, effects/advanced blending and smart objects cannot be newly produced through excluded surfaces. UI configuration does not participate in native decoding/encoding, remove legal stored layers, or flatten content. Main defaults to full independent admission; no ADA/embedded dependency or plugin framework.

The fixed final repair bundle is built clean from embedded6a2d2dedd3472417d495ad4bb4ccbffad908fc89/mainBaseb369c453969e28fd1f28f1da544b921dfe73caac; bundleab12cc5dc08de98a0d818e88d838768f2002c9e32524af91ee1a3498700aa20d, source5971cd21a8a4923e57ec53fd72c71b50da2d4e8f478f9eccde62a3277278483e. Main access/native27 checks, embedded access/native/lifecycle/RPC47 checks and types/build passed. Later documentation commits do not relabel this build source. ADA owns recovery/candidate persistence and the final packaged-window record.


## F1–F2 Follow-up Contract (2026-11-09)

通用main的line origin.x/y为起点、w/h为signed endpoint delta；native只对line接受有界负/零增量，仍拒绝其它shape负尺寸与非有限值，路径/appearance/可编辑性保留，native版本仍1。规范见 [Native v1](../engineering/NATIVE_FORMAT.md#signed-line-origin-clarification-2026-11-09)。

直接LayerOps、LayersPanel按钮/上下文、Lock all及mask生产入口使用相同action/feature admission。当前新调整层自动带mask，因此创建action依赖masks feature；Props移除背景、Select-and-Mask的mask输出/带mask新层均受相应许可，普通Selection输出保留。visible/enabled独立，隐藏本身不改变执行许可；配置不参加codec读取/保留/保存，不删除合法存量。独立WP默认完整，无ADA业务或插件框架。

实际固定包源a7fa15a53236a8c11ce17c4cc0a082c67574b009（clean），mainBase331f0ba80a070103a0aff0bebabfc253d0472977；sourceHash a31014b7141d7ca1fffbe3c8e22b1eedb5877dc821a4c3de68af287a99f00112，bundleHash89feb63a285967af89d785f1c264406985e8f19909b9d874149c08e58279048a，port2/native1/policy1。main41项/embedded62项及types/build通过；后续59f81b5/1a3ea82及交接只改文档，不重标此包来源。ADA实际构建78db2197/drawing-c2937cd7的正式业务链路与同正式页受控host UI验证分开记录，详见关联03D最终交接。

### Background native output (2026-11-09 embedded follow-up)

Port v2 adds capturePreview(): an at-most-512px PNG from the last successfully published immutable native checkpoint, with its checkpoint identity. A paired consumer must feature-check this additive method. save/captureNative emit native only; saveAndCapture explicitly requests full checkpoint PNG for generation. Native output reserves one output slot, but edit protection covers only COW snapshot capture. Serialization/composition run in an embedded worker importing the existing codec, with bounded class transport adaptation (no live buffer transfer). A receipt marks only its captured history entry; newer edits remain dirty. requestClose still joins pending output; host owns product save/leave policy. Independent main is unchanged.

The paired fixed client additionally exports createNativePreviewWorker(): a local module worker accepting {kind:'preview', native:Uint8Array}. It decodes with the same native codec, composites and emits a bounded PNG. A host may transfer its independently read native bytes and retain this worker after destroying the editing iframe. It owns version/CAS checks and must terminate the worker after settlement/timeout. No editor singleton or business persistence runs in this worker.
