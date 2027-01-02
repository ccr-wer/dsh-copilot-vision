# Vision-Pilot

为 DSH（DeepSeek Harness）打造的本地桌面 Computer Use 增强插件（Windows 完整验证，macOS 与 Linux/X11 已接入）：让模型不仅能「看」屏幕，还能「等」变化、并「精准」操作。纯 JS 生态实现——无 sharp、无 OpenCV、无重型 native 图像库，唯一的 native 依赖是 robot-ts 随包分发的预编译模块。

## 核心设计

### 纯本地桌面执行

插件只面向本地桌面：经 robot-ts 直连系统 API（屏幕捕获 + 鼠标注入 + 键盘注入 + 低层键盘钩子），不建立任何远程连接，也不注册远程工具。V1.4.0 起正式确立纯本地化路线，此前预留的 SSH / 远程执行接口与依赖已整体移除。平台边界：Windows 为完整验证平台；macOS 与 Linux/X11 的代码路径已接入（依赖 robot-ts 各自平台的预编译；macOS 需辅助功能与屏幕录制两项 TCC 授权），但都尚未在真机回归；Linux Wayland 会话只有 uinput 键盘与相对鼠标、没有全局截屏，插件会在捕获与绝对定位处明确报错并引导改用 X11。代码里没有按平台分支的功能开关——能不能做，一律由 robot-ts 运行时上报的 `capabilities` 决定。

### 动态视觉感知：不传全屏，传差分

`vp_screenshot_diff` 用 pixelmatch 逐像素比对，4 邻域连通块合并，小于 100 像素的噪声（光标、闪烁）直接丢弃，把「哪里变了」而不是「整屏是什么」交还给模型。`vp_wait_change` 更进一步：在内存里截屏比对，**轮询期零落盘**，变化出现的瞬间才落一张正式截图，且轮询间隔带「呼吸阀」——初始 100ms，连续 1 秒没变化放宽到 200ms，超过 2 秒放宽到 500ms，降低底层截屏句柄的申请频率。检测到变化后还会走「静默期」：再按 100ms 观察，连续 3 次（约 300ms）没有新的实质变化才交还控制权，避免在逐字渲染中途返回；期间又变了就重置计时，最多观察 2 秒（`settled:false` 表示触顶）。「等页面加载」从反复截图碰运气，变成一次有明确语义的等待。两个工具都支持可选 `region`（物理像素局部区域）：只比对/等待该区域，区域外任何变化（比如聊天区的流式输出）都被彻底忽略，返回的 `bbox`/`offset` 仍是全屏绝对坐标。换显示器或改缩放后坐标即不可信——宽高或 scaleFactor 不一致直接报错，绝不重采样硬算。网格放大图不再固定 4 倍：按区域面积自适应倍率——≤50,000 物理像素 4x、≤200,000 2x、更大 1x 只画网格，大区域不再产出巨图；同时以「放大后单边 ≤2,000 像素」兜底，4,344×4 这类细长条不会被放大成 17,376 宽的畸形长图。每个区域以 `gridScale` 字段标明实际倍数。`coverage` 只是变色像素的比例，白底同类元素位移时可能仅 2% 却已改天换地——判断变化要看 `regions` 与 `gridPath` 的实际内容，不能只看覆盖率。上下文策略同样内置在工具 description 里（「长程上下文纪律」）：旧图会被清理、历史路径随时可能失效，模型必须以最新一次观察为准，偏离预期就直接重新截图，不翻历史记录。

### 虚拟鼠标：不移动真实指针的模型专属光标

V1.7 新增 `vp_mouse_*` 家族：模型操作的是插件自己的**虚拟光标**，而不是用户电脑上的真实鼠标指针。两者完全独立——`vp_mouse_move` 只更新插件内部位置（纯状态，不需要授权、不加载原生模块、不产生系统事件）；`vp_mouse_click` / `vp_mouse_click_relative` / `vp_mouse_drag` / `vp_mouse_scroll` 按平台把事件只投递给坐标下的窗口或应用进程，真实光标坐标在整个过程中纹丝不动（Windows 本机 live 回归验证：光标坐标前后一致，靶窗口照常收到点击/双击/拖拽/滚轮）：

- **Windows**：常驻 PowerShell 助手，`WindowFromPoint` → `ScreenToClient` → `PostMessage` 投递 `WM_MOUSEMOVE` / `WM_*BUTTONDOWN/UP` / `WM_*BUTTONDBLCLK` / `WM_MOUSEWHEEL` / `WM_MOUSEHWHEEL`。
- **macOS**：按需用 `clang` 编译一个极小的 C 助手（缓存在 tmpdir，首次使用需 Xcode Command Line Tools，缺失时会报 `xcode-select --install` 指引）；`CGWindowListCopyWindowInfo` 找到坐标下的窗口属主 pid，再用 `CGEventCreateMouseEvent` + `CGEventPostToPid(pid, event)` 只发给目标进程。坐标从物理像素除以 `scaleFactor` 换算成逻辑点；需要宿主的**辅助功能**权限（未授权时报错并给出「系统设置 → 隐私与安全性 → 辅助功能」指引）。macOS 路径已通过坐标换算/参数构造等纯函数单元测试，但尚未在真机实测。
- **Linux/X11**：按需用 `cc` / `gcc` / `clang` 编译一个 libX11 C 助手（缓存在 tmpdir，需 `build-essential` 与 `libx11-dev`）；`XTranslateCoordinates` 逐层找到坐标下最深的窗口，`XSendEvent`（NoEventMask，直接送给窗口属主客户端）投递 `MotionNotify` / `ButtonPress` / `ButtonRelease`，并尝试用 `XSetInputFocus` 把顶层窗口设为焦点。直接使用物理像素坐标（X11 root 坐标）；滚轮用 X11 按钮 4/5/6/7（`unit="pixel"` 折算为约 120 像素一档、最多 50 档）。**仅支持 X11 会话**：Wayland（`XDG_SESSION_TYPE=wayland` 或无 `DISPLAY`）会明确报错，不会退回移动真实鼠标。已通过参数构造/响应解析/会话判定等纯函数测试，尚未在 Linux 真机实测。

- **可视化**：虚拟光标定位后，`vp_screenshot` 会额外返回 `cursorPath` 视图（白底黑边箭头 + 红色尖端锚点，尖端即虚拟光标物理坐标）。原始截图 `path` 逐字节不变，差分 / 落点校验 / 归档 / `localPath` 仍只用原始截图，不会被光标像素污染。
- **工具集**：`vp_mouse_move`（定位）、`vp_mouse_click`（单击/双击/右键/中键，可省略坐标沿用当前位置）、`vp_mouse_click_relative`（复用 95% 落点校验，走虚拟投递）、`vp_mouse_drag`（按下→分步移动→抬起，异常也补发抬起）、`vp_mouse_scroll`（行/像素，`deltaY>0` 向上、`deltaX>0` 向右）、`vp_mouse_state`（只读查询位置/屏幕几何/平台支持）。
- **授权与急停**：click / drag / scroll / click_relative 共享 V1.3 的 `persistent` 授权与 Shift+Space 急停；未授权直接拦截。拖拽由助手一次完成，急停后最多完成已经开始的这一次拖拽（与 `vp_type` 的分块语义一致）。
- **真实鼠标工具作为降级方案保留**：原有 `vp_click` / `vp_click_relative` 仍走 robot-ts，会移动真实指针。默认仍走虚拟鼠标；仅当用户明确要求，或虚拟鼠标投递失败 / 目标界面明显不响应（点击后无变化、合成事件被忽略等）且已向用户说明时，模型才可改用它们降级，并在 `thought` 里标明是降级到真实鼠标。虚拟鼠标失败的错误信息也会带上这条降级指引。
- **边界**：虚拟事件投递支持 Windows、macOS 与 Linux/X11（其他平台或 Linux Wayland 直接报错，不静默退回真实鼠标）；投递的是窗口消息 / 定向 CGEvent / XSendEvent 合成事件而非系统硬件输入，部分依赖真实输入队列的程序（独占全屏游戏、管理员权限窗口、UWP/受保护进程、忽略合成事件的 X11 工具包等）可能不响应；需要真实键盘焦点时请配合 `vp_type` / `vp_key`，它们仍作用于当前焦点控件。

### 无障碍树：视觉之外的语义快照（V1.8 起，V1.9 接入 Linux AT-SPI）

`vp_a11y_tree` 读取窗口的控件树（Windows 走 UI Automation ControlViewWalker；macOS 走 AXUIElement；Linux 走 AT-SPI）：每个节点返回 `ref`、`depth`、`role`（Button / Edit / CheckBox / Text / Window…）、`name`、`value`（可读时）、`automationId`、物理像素 `bounds`、`center`、`enabled` 与 `focused`。默认读前台窗口，也可传 `x/y` 定位该坐标下的窗口；`maxDepth`（默认 6，1~15）、`maxNodes`（默认 200，1~1000）防止树过大，超出时 `truncated=true`；Windows 默认跳过 `IsOffscreen` 节点，macOS 无此属性、默认跳过零面积节点（`includeOffscreen=true` 保留）。

- **macOS**：按需用 `clang` 编译 AXUIElement C 助手（缓存在 tmpdir，需 Xcode Command Line Tools 与宿主的「辅助功能」权限）；AX 坐标是逻辑点，先除以 `scaleFactor` 换算成传给辅助功能的定位点，返回前再乘回 `scaleFactor` 统一成物理像素；`window.hwnd` 字段承载目标进程 `pid`。macOS 路径已通过坐标换算/参数构造/结果归一化纯函数测试，但尚未真机实测。
- **Linux**：通过 `python3` + `python3-pyatspi` 读取 AT-SPI 无障碍总线（需要 `at-spi2-core` 且桌面已启用辅助功能）；前台窗口取 `STATE_ACTIVE` 的 window/frame，坐标模式用 `getAccessibleAtPoint` 并上溯到顶层窗口；AT-SPI 的 `getExtents(DESKTOP_COORDS)` 直接当作屏幕像素坐标输出（不乘 scaleFactor），`window.hwnd` 承载目标进程 `pid`。依赖缺失/总线无应用/坐标下无窗口时均会给出可操作的错误提示；已通过参数构造/结果归一化纯函数测试与嵌入 Python 脚本的语法校验，尚未在 Linux 真机实测。

- **与视觉互补**：截图确认「长什么样」，无障碍树确认「是什么控件、叫什么、有没有值」；`center` 与 `vp_screenshot` / `vp_mouse_click` 同为物理像素坐标系，找到控件后可直接把 `center` 交给 `vp_mouse_move` + `vp_mouse_click`（或 `vp_mouse_click` 直接传 x/y）。
- **只读**：`vp_a11y_tree` / `vp_a11y_diff` / `vp_wait_a11y_change` 不移动真实鼠标、不产生系统输入、不需要授权。
- **平台与边界**：支持 Windows、macOS 与 Linux（AT-SPI，需 `python3-pyatspi` 与 `at-spi2-core`）；其他平台会明确报错，不返回空树。自绘界面、游戏、部分画布应用暴露的节点很少，此时回退视觉工具；传统 WinForms 控件经 MSAA 桥接常只报 `Pane`，已按窗口类名保守推断 Button / Edit / Text / ComboBox，值可能读不到。

#### V1.10 元素级操作与语义验证

`vp_a11y_tree` 额外返回 `snapshotId`（进程内快照，保留最近 30 份，重启后失效），后续工具可基于它按 `ref` 操作与验证：

- **`vp_a11y_action`**：按 `snapshotId + ref` 执行原生语义动作——`invoke`（按钮/链接触发）、`set_value`（写入输入框值，需 `value`）、`toggle`（勾选/取消）、`expand` / `collapse`、`select`、`focus`、`scroll_into_view`。
  - Windows 走 UIA Pattern（Invoke/Value/Toggle/ExpandCollapse/SelectionItem/ScrollItem/SetFocus），macOS 走 `AXUIElementPerformAction` / `AXSetAttributeValue`，Linux 走 AT-SPI Action / Value / EditableText / Component。
  - **原生失败兜底**：`invoke` / `toggle` / `select` / `expand` / `collapse` / `focus` 原生不可用（如不支持 Pattern、元素无 Pattern）时，自动回退到虚拟鼠标点击该节点的 `center`，返回 `method:"virtual_mouse"` 与 `fallbackReason`；`set_value` / `scroll_into_view` 不做点击兜底。
  - 需要持续授权（persistent）与 `thought` 旁白；动作前用快照定位符（Windows RuntimeId + 路径、macOS pid + 窗口索引 + 路径、Linux AT-SPI 路径）重新定位并校验，界面变化导致路径失效时报错并提示重新读取 `vp_a11y_tree`。
- **`vp_a11y_diff`**：立即重读无障碍树与 `baseline` 快照做语义差分，返回 `added` / `removed` / `changedNodes`（逐字段 from/to：role/name/value/automationId/enabled/focused/bounds）/ `windowChanges` 与 `summary`；每次调用保存当前快照并返回 `currentSnapshotId`，可链式作新 baseline。
- **`vp_wait_a11y_change`**：轮询无障碍树直到出现语义变化或超时（`timeoutMs` 默认 3000、上限 30000；`pollIntervalMs` 默认 250、最小 50）；超时不保存快照、不消耗 snapshotId。与 `vp_wait_change`（像素）互补，适合验证点击/输入/无障碍动作后「控件出现、值变了、焦点移动」；自绘界面无无障碍变化时改用像素等待。
- 平台边界：Windows 真机 live 已验证（WPF 靶窗口 invoke/set_value/toggle + diff/wait）；macOS/Linux 的动作与 diff/wait 仅经过纯函数与逻辑层验证，尚未真机实测。

### 人机共驾安全：持续授权 + 物理热键急停

V1.3 起授权只有三态：`unauthorized` / `pending-persistent` / `persistent`。铁律：**授权只由人的动作进入和撤销，不由时钟改变**——没有到期时间，没有剩余毫秒，持续授权等再久都不失效（回归测试用 35 秒等待证明这一点）。

- **进入授权**：按 Shift+Space 直接进入持续授权；或模型调 `vp_request_auth(mode='persistent')`，你在问答卡片上确认一次。
- **急停**：任何时候再按一次 Shift+Space，立即回到 `unauthorized`。这是物理热键，不经过模型、不依赖宿主 UI。
- **热键失效即收权（Fail-Closed）**：热键是急停的唯一通道，它一旦失效就不能继续留着持续授权。EventTap 启动失败、监听线程退出、心跳（默认每 2 秒）发现钩子不再活跃，都会立刻把状态强制收回 `unauthorized` 并写一条 `revokeAll` 审计；不会出现「授权还在、却按不动撤销」的状态。
- **撤销与注入竞态**：每个动作在放行时记下授权代数，真正调用 robot-ts 前再用微任务同步复核一次。人按撤销的瞬间，正在飞的这一下最多落到「已执行的移动」为止，后续注入立即中止；已经排队的其他动作一并作废。
- **长文本可被打断**：`vp_type` 不再整段一次性派发，而是按每 40 个 Unicode 码点分块，**每块注入前都复核一次授权**。急停后最多再落下已经开始的那一块（40 个字符），剩余文本立即中止。按码点切分（`Array.from`）而不是按 UTF-16 码元 `slice`，中文、emoji、扩展区汉字都不会被从代理对中间劈开。
- **等待可被打断**：`vp_wait_change` 轮询期间一旦授权被撤销，立刻抛「授权已被撤销，等待中断」，不会空等到超时。
- **未授权即拦截**：`vp_click` / `vp_click_relative` / `vp_type` / `vp_key` 在未授权时直接抛错并提示人类开启持续授权，不会自己弹卡片。
- **相对点击前强制落点校验**：`vp_click_relative` 点的是历史截图上算出的 bbox，页面一滚它就指向别的东西。所以注入前会按 bbox 现截一块当前画面，与该区域落盘的 `localPath`（模型当时看到的样子）逐像素比对：相似度 < 95% 直接抛错「目标区域已发生位移或变化，请重新截图定位」，**鼠标纹丝不动**。截不了图、参照图已被清理、bbox 已出当前屏幕，同样拒绝——校验做不成不放行。
- **审计**：JSON Lines 记录每次授权迁移，以及每次注入的放行/拒绝（`actionAllowed` / `actionDenied`）与每次落点校验的结果（`landingChecked` 记相似度、`landingDenied` 记拒绝原因），只记动作与工具名，不记任何按键内容。

为什么取消单次授权：V1.2.2 实测发现，点卡片上的「允许」会把焦点抢回 DSH 窗口，紧接着的注入就落进错误窗口。V1.3 让键盘与鼠标共用持续授权，注入前不再有任何焦点跳转。

<!-- 配图位 1：授权问答卡片截图（宿主内 vp_request_auth 弹出的人类确认卡片） -->

### 位置编码注入

大模型在原尺寸小图上数错行、估偏上百像素是常态。Vision-Pilot 把坐标计算交还给代码：每个差分区域附一张 `gridPath` 放大图——按区域面积与单边长度自适应倍率（4x / 2x / 1x，放大后单边 ≤2,000 像素）的最近邻放大，每 20 物理像素一条半透明红线，网格原点就是区域左上角（pngjs + 手写 Bresenham，零新增依赖）。模型只负责数格子、报百分比，`vp_click_relative` 完成精确换算。实测：模型按网格估点落进文字区，误差 ≤ 2.5px；同一场景靠肉眼估坐标偏过 111px。

<!-- 配图位 2：vp-grid-*.png 网格放大图示例（自适应倍率 4x/2x/1x 且单边 ≤2,000 像素，红线每格 = 20 物理像素） -->

数得准不等于点得对：网格算出的坐标只在「截那张图的那一刻」成立。落点校验的 95% 阈值不是拍的，是量出来的（1920x1200@1.25，Windows SendInput 后端）：

| 场景 | 相似度 |
|---|---|
| 静态屏幕隔 3 秒同区域连拍 | 恰好 1.0000（差异 0 像素，不存在噪声底） |
| 历史 `localPath` vs 同 shot 同 bbox 重裁（208 例） | 恰好 1.0000 |
| 同图错位 1 像素（滚动代理） | 0.89 |
| 跨截图同 bbox，界面确实变了（20 例） | 0.0000 ~ 0.1970 |
| 系统光标停在区域内 vs 停在别处 | 判定差异 0（鼠标指针不会把落点校验带偏；最坏情况是误拒重截，不会放过错点） |

「没变」是 1.0，「变了」最多 0.2，0.95 落在一条实测空带里。取向是低漏放、可误拒：多截一次图只多一轮调用，按错坐标点下去可能不可逆。校验走 `screen.capture(bbox)` 只截那一小块（实测与「全屏截图后裁剪」逐字节相同，约 16ms），不落盘、不占 `shotId`——全屏 `vp-shot-*` 是永久证据链，一次性中间产物不该写进去。

**已知边界**：判据只看像素，区域本身若是纯色（无特征），滚动多少都看不出来——差分能产出这种区域，校验也就拦不住。这种情况下模型看到的网格图同样是一片空白，实际可用性由视觉本身决定，不由校验兜底。

## 工具集

| 工具 | 一句话 |
|---|---|
| `vp_screenshot` | 截主屏全屏，返回 `shotId`——后续一切操作的句柄。 |
| `vp_screenshot_diff` | 与历史截图逐像素差分，输出差异区域 + 网格放大图；可选 `region` 只比对局部。 |
| `vp_wait_change` | 轮询等待屏幕变化（呼吸阀动态降频 100→200→500ms），检出变化后过约 300ms 静默期（上限 2 秒）确认渲染稳定再返回；超时不消耗 shotId；可选 `region` 只盯局部。 |
| `vp_a11y_tree` | 读取窗口无障碍树（Windows UI Automation / macOS AXUIElement / Linux AT-SPI）：角色/名称/值/AutomationId/物理像素 bounds 与 center，返回 `snapshotId`；只读，不需授权。 |
| `vp_a11y_action` | 按 `snapshotId + ref` 执行原生无障碍动作（invoke/set_value/toggle/expand/collapse/select/focus/scroll_into_view）；原生失败时可自动回退虚拟鼠标点击 center；需持续授权。 |
| `vp_a11y_diff` | 重读无障碍树并与 baseline 快照做语义差分（added/removed/changedNodes/windowChanges），返回 `currentSnapshotId`；只读。 |
| `vp_wait_a11y_change` | 轮询等待无障碍树出现语义变化，超时不消耗快照；只读。 |
| `vp_mouse_move` | 移动虚拟光标到物理坐标（纯内部状态，不移动真实指针、不需要授权）。 |
| `vp_mouse_click` | 用虚拟鼠标单击/双击（可省略坐标沿用当前位置；不移动真实指针；需持续授权）。 |
| `vp_mouse_click_relative` | 在差分区域网格图内用虚拟鼠标按相对百分比点击/双击（复用 95% 落点校验；不移动真实指针；需持续授权）。 |
| `vp_mouse_drag` | 用虚拟鼠标从起点拖拽到终点（按下→分步移动→抬起；不移动真实指针；需持续授权）。 |
| `vp_mouse_scroll` | 用虚拟鼠标滚动滚轮（行/像素，不移动真实指针；需持续授权）。 |
| `vp_mouse_state` | 只读查询虚拟鼠标位置、屏幕几何与平台支持。 |
| `vp_click` | 【真实鼠标·降级方案】按绝对物理坐标点击（内部换算逻辑坐标，会移动真实指针，需持续授权；默认用 `vp_mouse_click`，仅用户明确要求或虚拟鼠标失败时降级使用）。 |
| `vp_click_relative` | 【真实鼠标·降级方案】在差分区域的网格图内按相对百分比点击（会移动真实指针；默认用 `vp_mouse_click_relative`，仅用户明确要求或虚拟鼠标失败时降级使用）。 |
| `vp_type` | 在当前焦点输入一段文本（Unicode 直注，中英文通吃；按 40 码点分块、每块前复核授权，急停最多只多落一块；**绝不自动回车**；需持续授权）。 |
| `vp_key` | 发送一次按键或组合键（enter / tab / esc / ctrl+c）；**回车只能由它触发**；需持续授权。 |
| `vp_request_auth` | 请求人类开启持续授权（仅 `mode='persistent'`），经宿主问答卡片等待确认。 |
| `vp_auth_status` | 只读查询授权状态、热键可用性与审计日志路径。 |
| `vp_summarize` | **收工必调**：归档关键截图、写入总结，清空其余全部临时碎片。 |

## 语义级记忆压缩（vp_summarize）

临时图会跨会话堆积。`vp_summarize` 让模型在**一个任务周期结束、准备收工或切换任务时**主动做一次收尾：

1. `keepShotIds` 里的关键截图（例如「初始页」和「结果页」）被移进 `archives/` 子目录，索引路径同步更新——归档后仍然可以做差分回看；
2. `summary` 连同本次保留清单追加写入 `archive-summary.txt`；
3. 当前目录下其余所有 `vp-shot-*`、`vp-diff-*`、`vp-grid-*` 立即删除，返回各类碎片数量。

**保护区**：`audit.log`（证据链）、`shot-index.json`（shotId 播种与相对点击依赖）、`archives/`（冷存储，一次归档永久保留）永远不会被删除。被清理掉的 shotId 在索引里保留条目，避免 `nextShotId` 回退导致旧 shotId 静默指向新截图；此时对它们做差分/等待会得到「文件已被 vp_summarize 清理，请重新截图」的明确错误。

与 `paths.js` 里的 `cleanupVisualFragments`（启动时删 3 天前的 diff/grid）**不冲突**：那个是按时间的兜底，只碰 diff/grid；本工具是按语义的主清理，目标集合是它的超集。

## 键盘注入：与鼠标共用持续授权

键盘能力分两个工具：`vp_type` 负责输入文本，`vp_key` 负责发送按键与组合键。V1.3 起键盘不再有独立的逐次确认通道，规则只有四条：

1. **键盘与鼠标共用 `checkCanClick()`**——`persistent` 下两者一律直接放行，`unauthorized` 下一律直接拦截。注入前不再弹卡片，因此不会出现「点允许 → 焦点跳回 DSH → 注入落错窗口」。
2. **`vp_type` 绝不自动发送 Enter**——回车只能由 `vp_key` 单独触发，且必须在 `vp_key` 的 `thought` 里说明意图。
3. **每个动作工具都要写旁白**——`vp_click` / `vp_click_relative` / `vp_type` / `vp_key` 都带必填的 `thought` 参数，用一句自然语言说明当前动作，原样回显在返回 JSON 里，作为给人看的进度旁白。
4. **`vp_type` 按 40 码点分块注入**——每块前复核一次授权，急停后剩余文本立即中止；切分按 Unicode 码点进行，不会切坏中文或 emoji。

### 输入法（IME）实测结论（Windows）

robot-ts 有两条注入通道，本插件按键的性质分流：

| 通道 | 底层 | 适用 |
|---|---|---|
| Unicode 直注 | `KEYEVENTF_UNICODE` | 文本字符，绕开键盘布局与输入法 |
| 真实扫描码 | `KEYEVENTF_SCANCODE` | 控制键与组合键，保留真实按键语义 |

本机中文输入法（WeType）实测会**吞掉扫描码注入的字母键**：按下不落字，要到下一次 Enter 才吐出幽灵字符；还会把引号改写成中文弯引号。因此 `vp_key` 对「无修饰键的字符键（字母/数字/符号）」改走 Unicode 直注——`vp_key "a"` 会立刻落下 `a`，不会留下幽灵文本。控制键（enter / esc / tab / 方向键 / backspace / delete / f1-f12）、空格、以及任何带 ctrl / alt / meta 的组合键走真实扫描码：实测 Ctrl 修饰键确实送达（Ctrl+V 能粘上内容），Shift+End 能选出整段。返回值里的 `method` 字段会告诉你这次走的是哪条通道。

注意：如果用户正在用输入法打字，组合串还挂在输入法里，此时 `vp_key enter` 会把它一起提交出去。

macOS 与 Linux 均未复测：字符键仍走 Unicode 直注（各平台都不经过输入法），后端若声明 `canTypeUnicode=false` 则退回扫描码；输入法组合串被 `vp_key enter` 一并提交这一现象在 macOS、Linux（fcitx/ibus）上都未验证。

## 长程任务工作流（The OSA V Loop）

这段协议内嵌在全部 10 个工具的 description 里，模型每次调用都会被提醒：

1. **观察 Observe**——每步开始前，用截图或差分确认当前屏幕状态。
2. **行动 Act**——点击目标（绝对坐标或相对百分比）。
3. **等待 Wait**——点击后必须立刻 `vp_wait_change`。绝对禁止连续两次点击（盲点）：第二次点击必须以界面反馈为前提。
4. **验证 Verify**——结合变化区域与超时判断是否达标；`timeout:true` 意味着可能失败或卡死，必须重新截图观察、重新规划，绝不盲目重试。

模型的工作日志就是它自己每一次工具调用的原始 JSON 返回——纠错靠重读上一步的返回，不靠想象。

<!-- 配图位 3：OSA V Loop 循环示意图（观察→行动→等待→验证） -->

## 快速开始

```bash
# 从 npm 安装
DSH_HOME=<DSH_HOME> dsh plugin --profile web add dsh-copilot-vision

# 或从本地 tarball 安装（开发调试）
npm pack
DSH_HOME=<DSH_HOME> dsh plugin --profile web add file:<绝对路径>/dsh-copilot-vision-1.6.0.tgz
```

- **宿主**：web（问答卡片授权）/ headless（无 UI 答者，只能 Shift+Space，需真人在场）/ desktop（待 DSH 市场审核后内置验证）。
- **授权**：按 Shift+Space 开启或撤销持续授权；模型也可调 `vp_request_auth(mode='persistent')` 请求，你在卡片上确认一次。单次授权已取消。热键在插件加载后约 250ms 才生效——启动关键阶段不加载 robot-ts 原生模块（原生段错误是唯一无法被 try/catch 接住的故障面）；这段时间内 `vp_auth_status` 会返回 `hotkeyAvailable:false` 并说明原因。
- **平台**：本地主屏。Windows 完整验证；macOS 与 Linux/X11 已接入但未在真机回归。macOS 首次使用需在「系统设置 → 隐私与安全性」授予宿主应用的**辅助功能**与**屏幕录制**权限，改完授权必须重启宿主进程；Linux 需 X11 会话（XTest + XRandR + XRecord），Wayland 会话没有截屏、也没有全局钩子，请改用 Xorg 会话；若走 uinput 注入还需 `/dev/uinput` 读写权限（input 组或 udev 规则）。未拿到全局钩子时插件按 Fail-Closed 收回授权并在错误里给出对应授权入口。pnpm 11 拦截构建脚本时，在 profile 的 `pnpm-workspace.yaml` 中允许 `robot-ts` 构建；native 缺失时插件仍可加载，调用时返回可读错误。
- **落盘**：截图、索引、审计日志默认在 `os.tmpdir()/vision-pilot-shots/`，`VP_SHOT_DIR` 可整体重定向。
- **迭代**：tarball 是快照，同版本重新 `add` 会被判 "Already up to date"——改源码后标准流程是 `npm pack` → `remove` → `add`。
- **版本兼容**：宿主门禁由 `package.json` 的 `engines.dsh: ">=0.1.5-rc.1"` 单独决定。判定发生在 `dsh-app-boot/plugin-compatibility.ts`，用 `semver.satisfies(runtimeVersion, range, { includePrerelease: true })`，且 `runtimeVersion` 取的是 **DSH 发布版本**（`@deepseek-ai/dsh-app-boot` 自己的 version），不是 `dsh-tools` 的版本；`engines.dsh` 一旦存在，`peerDependencies` 完全不参与门禁（仍保留，用于如实描述编译期依赖）。用下界而不是 `^0.2.2-rc.5` 这类写法，是因为 `^x.y.z-prerel` 会脱糖成 `>=x.y.z-prerel <(x.y.z+1)-0`，而 `0.3.0-rc.1 > 0.3.0-0`——**每一根新的 rc 线都会被结构性地排除**，这正是过去每次 DSH 升级插件就显示「未运行」的根因。放开门禁不等于真兼容：宿主升版后仍要核对 `defineTool` 契约（0.3.0-rc.1 实测仍要求 `output: { schema, render }`、`parameters` 仍为 map 风格）；真不兼容时 `createPluginSafe` 把失败收敛成「零工具注册 + 一行宿主日志」，不会带崩宿主。应急也可用宿主自带的 `dsh plugin allow-version` 按 `name@version` × 精确 runtime 版本豁免，但每次升级都要重授，不是长久之计。

## 限制与边界

- **输入能力边界**：键盘输入（`vp_type` 文本 / `vp_key` 按键与组合键）；鼠标侧虚拟鼠标支持移动、单击/双击、拖拽、滚轮（`vp_mouse_*`），真实鼠标降级工具 `vp_click` / `vp_click_relative` 仍只有单击。键盘只作用于**当前焦点控件**，模型无法自己「在地址栏输入」前必须先用鼠标点中输入框。
- **无障碍树边界**：`vp_a11y_tree` / `vp_a11y_action` / `vp_a11y_diff` / `vp_wait_a11y_change` 支持 Windows（UI Automation）、macOS（AXUIElement，需辅助功能权限与 Xcode Command Line Tools）与 Linux（AT-SPI，需 `python3-pyatspi` + `at-spi2-core` 并启用辅助功能）；快照只在当前宿主进程内有效（保留 30 份），界面变化导致原生路径失效时需重新读取；自绘界面/游戏节点少且可能无无障碍变化，需回退视觉工具；WinForms 经 MSAA 桥接时 ControlType 多为 Pane，已按窗口类名保守推断，Pattern 缺失时 `vp_a11y_action` 会回退虚拟鼠标点击；Linux 上 AT-SPI 坐标为屏幕像素（HiDPI/Wayland 缩放环境下可能与物理像素不一致）。
- **失败只降级、不外抛**：工具定义或注册阶段失败（dsh-tools 换了签名、工具重名、schema 被宿主驳回）只记录一行日志并跳过，其余工具照常注册；热键初始化全程 try/catch，失败时 `hotkeyAvailable:false` 并按 Fail-Closed 收回授权。插件不会把异常抛给宿主，也不会在宿主启动路径上加载原生模块。
- **输入法干扰**：中文输入法会吞掉扫描码注入的字母键（按下不落字，要到下一次 Enter 才吐幽灵字符）。插件已对无修饰键的字符键改走 Unicode 直注绕开它，但用户在输入法里挂着的组合串仍会被 `vp_key enter` 一起提交。
- **聊天窗口自干扰**：宿主聊天窗口的流式重绘会被当成屏幕变化（实测覆盖率约为变化门限的 14 倍）。等页面加载时，优先给 `vp_wait_change` / `vp_screenshot_diff` 传 `region` 只盯目标区域，或先把聊天窗口移出主屏、最小化。
- **真实鼠标移动不可检测 / 虚拟光标可见**：Windows 屏幕捕获不含硬件光标，挪真实鼠标不产生任何像素变化；虚拟光标由 `vp_screenshot` 的 `cursorPath` 叠加视图显式画出，便于模型确认位置。虚拟输入投递支持 Windows（窗口消息）、macOS（`CGEventPostToPid`，需辅助功能权限与 Xcode 命令行工具）与 Linux/X11（`XSendEvent`，需 C 编译器与 `libx11-dev`；Wayland 不可用），不移动真实指针；部分依赖真实输入队列的程序可能不响应。
- **热键无法区分真人与合成按键**：按键事件流不携带注入标记，审计日志只作事后追溯、不作防伪。真正的护栏在插件之外——宿主安全分类器与操作纪律。
- **静默摘钩不可观测**：心跳只能读到 robot-ts 暴露的「监听线程是否存活」。Windows 若在消息循环仍在跑的情况下静默卸掉低层钩子，绑定层看不到；此时心跳无法判定失效。插件启动失败与线程退出这两条路径已按 Fail-Closed 处理。
- **无热键时的残余风险**：EventTap 启动即不可用时，插件不会自动收权（启动状态本就是 `unauthorized`），但人仍可通过 `vp_request_auth` 卡片确认进入 `persistent`——此时没有物理急停通道。是否放行由人在卡片上判断；本轮未禁止该路径。
- **macOS 未真机验证**：TCC 授权 → EventTap 建立 → 截屏这条链路，以及 Retina 缩放下的坐标换算，都没有在真机跑过。未授权辅助功能时 `start()` 抛错，已按 Fail-Closed 收权并附授权指引；已授权后系统中途收回权限的情形未测。macOS 上若当前没有可用热键，`vp_request_auth` 仍可让人确认进入 `persistent`，此时同样没有物理急停通道。
- **Linux 未真机验证**：只在 X11 会话下具备完整能力（截屏 / 绝对点击 / XRecord 全局钩子）；Wayland 会话下 `canCaptureScreen` 与 `canWarpCursor` 为假，截图类工具与按坐标点击会在能力闸门处直接报错，不静默降级；若原生后端在创建会话阶段就拒绝（例如没有 X11 显示），错误由 robot-ts 直接抛出，不附本插件的 X11 指引。uinput 后端对 `/dev/uinput` 的权限要求、fcitx/ibus 对扫描码注入的影响、以及 X11 多屏 `scaleFactor` 的表现都未实测。
- **索引并发**：截图索引整份覆盖写、不做跨进程并发保护，多进程共用 `VP_SHOT_DIR` 会互相覆盖；回归测试一律用独立目录。
- **临时目录卫生**：超过 3 天的差分/网格切片（`vp-diff-*` / `vp-grid-*`）会在插件启动时被自动清理；模型在收工时调用 `vp_summarize` 会把关键截图归档到 `archives/` 并清空其余全部碎片。基准截图（`vp-shot-*`）、审计日志、索引与 `archives/` 永久保留。

## 本地验证

> 以下脚本为开发期本机验证用，含本机绝对路径，**不随仓库与 npm 包分发**（`.gitignore` 已排除 `test-*.mjs`）。克隆仓库后需自备对应脚本。

```bash
node test-hotkey.mjs     # 热键 Fail-Closed：触发沿、心跳失效/抛错、启动失败、dispose 幂等（全假 Session）
node test-mvp.mjs        # 三态授权 + 热键急停/接管 + 撤销竞态 + 等待中断 + 无时钟衰减（约 45s，真实点击屏幕中心）
node test-diff.mjs       # 差分与索引（单元层不碰屏幕；--integration 需配合动屏）
node test-compat.mjs     # 兼容性门禁：逐字复刻宿主 plugin-compatibility 的判定，跑版本矩阵 + 本机 asar 真实版本（不碰屏幕、不注入）
node test-relative.mjs   # 网格渲染 + 相对坐标换算 + 未授权闸门（不截图、不注入）
node test-wait.mjs       # 轮询语义（--integration 配合静屏/动屏/假基线）
node test-keyboard.mjs   # 键名解析 + 注入通道分流 + 持续授权闸门（--live 会真的抢一次键盘焦点）
node test-summarize.mjs  # 记忆压缩：5 张截图保留 2 张，校验清理、保护区与幂等（不碰屏幕）
node test-platform.mjs   # 平台提示与能力位分流（可注入 platform，不碰屏幕、不 import native）
node test-virtual-mouse.mjs          # 虚拟鼠标单元层：渲染/状态/授权闸门/假输入派发/落点校验/工具注册（不碰屏幕）
node test-virtual-mouse.mjs --live   # 额外启动 WinForms 靶窗口，验证真实光标不动、窗口收到点击/双击/拖拽/滚轮
node test-a11y.mjs                   # 无障碍树单元层：参数校验 + 注册 + 差分/等待/动作兜底纯函数（不弹窗口）
node test-a11y.mjs --live            # 额外启动 WPF 靶窗口，验证真实 UI Automation 快照、invoke/set_value/toggle、Diff 与 Wait
```

---

License: MIT（见 LICENSE 与 package.json）。第三方依赖声明见 THIRD_PARTY_NOTICES.md。
