// 虚拟鼠标工具的业务逻辑（宿主无关）。
//
// 与 actions.js 里的 vp_click / vp_click_relative 的本质区别：
//   - vp_click 系走 robot-ts Session.mouse，会把用户电脑上的真实指针挪走；
//   - 这里的 vp_mouse_* 只驱动插件自己的虚拟光标：vp_mouse_move 仅改内部状态，
//     click / drag / scroll 通过 virtual-input.js 投递窗口消息，真实指针纹丝不动。
//
// 授权模型与其它注入工具一致：click / drag / scroll / click_relative 需要 persistent，
// 未授权直接抛错；vp_mouse_move 不产生任何系统事件，因此不需要授权。
//
// 本文件不 import @deepseek-ai/dsh-tools / cordis，测试可直接调用。

import { loadRobotTs } from './robot-ts.js'
import {
  captureGrant,
  assertGrantStillValid,
  allowInjection,
  normalizeThought,
  resolveRelativeTarget,
  verifyLanding,
} from './actions.js'
import { getStatus } from './auth.js'
import { logState } from './audit.js'
import {
  getVirtualMouse,
  setVirtualMousePosition,
} from './virtual-mouse.js'
import {
  isVirtualInputSupported,
  virtualClick,
  virtualDrag,
  virtualScroll,
} from './virtual-input.js'

// 与 robot-ts MouseButton / 助手脚本的 button 编号一一对应。
const BUTTON_INDEX = { left: 0, right: 1, middle: 2 }

function defaultVirtualInput() {
  return {
    supported: isVirtualInputSupported(),
    click: virtualClick,
    drag: virtualDrag,
    scroll: virtualScroll,
  }
}

// 真实鼠标降级指引：虚拟鼠标失败/不可用时，模型可经用户知情同意改用 vp_click / vp_click_relative。
const REAL_MOUSE_FALLBACK_HINT =
  '若目标界面无法用虚拟鼠标操作，且已向用户说明（在 thought 中告知），可改用真实鼠标工具 ' +
  'vp_click / vp_click_relative 作为降级方案（会移动真实系统指针）'

function assertSupported(tool, input) {
  if (!input.supported) {
    throw new Error(
      `${tool}: 虚拟鼠标的系统事件投递支持 Windows、macOS 与 Linux/X11；` +
      `当前平台 ${process.platform} 或会话不支持（Linux Wayland 无定向投递），不会自动退回移动真实鼠标。` +
      REAL_MOUSE_FALLBACK_HINT,
    )
  }
}

function parseButton(tool, button) {
  if (!Object.hasOwn(BUTTON_INDEX, button)) {
    throw new Error(`${tool}: button 必须是 left|right|middle，收到 ${button}`)
  }
  return BUTTON_INDEX[button]
}

function parseClicks(tool, clicks) {
  if (clicks !== 1 && clicks !== 2) {
    throw new Error(`${tool}: clicks 只能是 1（单击）或 2（双击），收到 ${clicks}`)
  }
  return clicks
}

/** 校验目标坐标：必须是有限非负数字，四舍五入到物理像素整数。 */
function parsePoint(tool, x, y, label = '坐标') {
  if (!Number.isFinite(x) || !Number.isFinite(y)) {
    throw new Error(`${tool}: ${label} x/y 必须是有限数字，收到 x=${x}, y=${y}`)
  }
  if (x < 0 || y < 0) {
    throw new Error(`${tool}: ${label} 坐标不能为负数，收到 (${x}, ${y})`)
  }
  return { x: Math.round(x), y: Math.round(y) }
}

function assertInBounds(tool, point, screen, label = '坐标') {
  if (point.x >= screen.width || point.y >= screen.height) {
    throw new Error(
      `${tool}: ${label} (${point.x}, ${point.y}) 超出主屏范围 ` +
      `0 <= x < ${screen.width}, 0 <= y < ${screen.height}（越界不会静默夹到边界）`,
    )
  }
}

/** 读取当前主屏几何（物理像素）。只用 robot-ts 的屏幕枚举，不调用任何鼠标注入。 */
async function readPrimaryScreen(load) {
  const { Session } = load()
  const session = await Session.create()
  try {
    const primary = await session.screen.primaryMonitor()
    const { width, height } = primary.physicalBounds.size
    return { width, height, scaleFactor: primary.scaleFactor }
  } finally {
    await session.dispose()
  }
}

/**
 * 解析动作目标：显式 x/y 优先，否则使用虚拟光标当前位置。
 * 两者都没有时抛错——未经定位的虚拟鼠标不该猜一个坐标去点。
 */
function resolveTarget(tool, args, label = '目标') {
  const hasExplicit = args.x !== undefined || args.y !== undefined
  if (hasExplicit) {
    return parsePoint(tool, args.x, args.y, label)
  }
  const vm = getVirtualMouse()
  if (!vm.positioned) {
    throw new Error(
      `${tool}: 虚拟鼠标尚未定位；请先调用 vp_mouse_move 定位，或在本次调用中传入 ${label}坐标 x/y`,
    )
  }
  return { x: vm.physical.x, y: vm.physical.y }
}

function logDispatchFailure(tool, grant, error) {
  const detail = error instanceof Error ? error.message : String(error)
  logState('actionDenied', 'tool', grant.state, getStatus().state, {
    tool, reason: '虚拟事件投递失败', detail,
  })
  throw new Error(`${tool}: 虚拟鼠标事件投递失败：${detail}。${REAL_MOUSE_FALLBACK_HINT}`)
}

/**
 * 移动虚拟光标。纯插件内部状态，不产生任何系统事件：
 *   - 不移动真实系统指针，也不加载 robot-ts 原生模块；
 *   - 不需要授权；越界检查在已知屏幕几何时生效（几何来自最近一次截图/点击动作）。
 */
export async function moveMouseAction(args = {}) {
  const tool = 'vp_mouse_move'
  const { x, y } = args
  const point = parsePoint(tool, x, y, '目标')
  const vm = getVirtualMouse()
  if (vm.screen !== undefined) {
    assertInBounds(tool, point, vm.screen, '目标')
  }
  const updated = setVirtualMousePosition({
    x: point.x,
    y: point.y,
    screen: vm.screen,
    action: tool,
  })
  return {
    thought: normalizeThought(args.thought, `虚拟鼠标移动到物理坐标 (${point.x}, ${point.y})`),
    moved: true,
    physical: { x: updated.physical.x, y: updated.physical.y },
    ...(updated.screen !== undefined ? { screen: updated.screen } : {}),
  }
}

/** 只读查询虚拟鼠标状态（不碰屏幕、不碰授权、不产生系统事件）。 */
export function mouseStateAction() {
  const vm = getVirtualMouse()
  return {
    positioned: vm.positioned,
    ...(vm.positioned ? { physical: vm.physical } : {}),
    ...(vm.screen !== undefined ? { screen: vm.screen } : {}),
    ...(vm.lastAction !== undefined ? { lastAction: vm.lastAction } : {}),
    platformSupported: isVirtualInputSupported(),
  }
}

/**
 * 虚拟单击/双击。默认落在虚拟光标当前位置；也可在同一调用里传 x/y 先定位再点击。
 * 不移动真实光标；点击前助手会先向目标窗口投递一条 WM_MOUSEMOVE。
 */
export async function clickMouseAction(args = {}, { load = loadRobotTs, input = defaultVirtualInput() } = {}) {
  const tool = 'vp_mouse_click'
  assertSupported(tool, input)
  const grant = captureGrant(tool)

  const { button = 'left', clicks = 1 } = args
  const buttonIndex = parseButton(tool, button)
  const clickCount = parseClicks(tool, clicks)
  const target = resolveTarget(tool, args, '目标')

  const screen = await readPrimaryScreen(load)
  assertInBounds(tool, target, screen, '目标')
  // 先复核授权再更新虚拟光标位置：撤销瞬间被拒绝的动作不应留下「光标已跳过去」的假象。
  await assertGrantStillValid(tool, grant)
  setVirtualMousePosition({ x: target.x, y: target.y, screen, action: tool })

  let response
  try {
    response = await input.click({
      x: target.x,
      y: target.y,
      button: buttonIndex,
      count: clickCount,
      scaleFactor: screen.scaleFactor,
    })
  } catch (error) {
    logDispatchFailure(tool, grant, error)
  }

  allowInjection(tool, { physical: target, button, clicks: clickCount }, grant.state)
  return {
    thought: normalizeThought(args.thought, `虚拟鼠标点击物理坐标 (${target.x}, ${target.y})`),
    clicked: true,
    clicks: clickCount,
    physical: { x: target.x, y: target.y },
    button,
    ...(typeof response?.class === 'string' ? { targetClass: response.class } : {}),
    ...(typeof response?.title === 'string' ? { targetTitle: response.title } : {}),
  }
}

/**
 * 虚拟拖拽：在起点按下，分步移动到终点，再抬起。
 * 起点默认是虚拟光标当前位置，也可用 fromX/fromY 指定；终点 toX/toY 必填。
 * durationMs 控制移动步数与步间隔（0 表示一步到位）；整段拖拽由助手进程一次完成，
 * 急停后最多完成已经开始的这一次拖拽（与 vp_type 的分块语义一致）。
 */
export async function dragMouseAction(args = {}, { load = loadRobotTs, input = defaultVirtualInput() } = {}) {
  const tool = 'vp_mouse_drag'
  assertSupported(tool, input)
  const grant = captureGrant(tool)

  const { toX, toY, button = 'left', durationMs = 200 } = args
  const buttonIndex = parseButton(tool, button)
  if (!Number.isFinite(durationMs) || durationMs < 0 || durationMs > 5000) {
    throw new Error(`${tool}: durationMs 必须是 0~5000 的数字，收到 ${durationMs}`)
  }
  const duration = Math.round(durationMs)
  const to = parsePoint(tool, toX, toY, '终点')

  let from
  if (args.fromX !== undefined || args.fromY !== undefined) {
    from = parsePoint(tool, args.fromX, args.fromY, '起点')
  } else {
    const vm = getVirtualMouse()
    if (!vm.positioned) {
      throw new Error(
        `${tool}: 虚拟鼠标尚未定位；请先调用 vp_mouse_move 定位，或传入起点坐标 fromX/fromY`,
      )
    }
    from = { x: vm.physical.x, y: vm.physical.y }
  }

  const screen = await readPrimaryScreen(load)
  assertInBounds(tool, from, screen, '起点')
  assertInBounds(tool, to, screen, '终点')
  await assertGrantStillValid(tool, grant)
  setVirtualMousePosition({ x: from.x, y: from.y, screen, action: tool })

  try {
    await input.drag({
      fromX: from.x,
      fromY: from.y,
      toX: to.x,
      toY: to.y,
      button: buttonIndex,
      durationMs: duration,
      scaleFactor: screen.scaleFactor,
    })
  } catch (error) {
    logDispatchFailure(tool, grant, error)
  }

  setVirtualMousePosition({ x: to.x, y: to.y, screen, action: tool })
  allowInjection(tool, { from, to, button, durationMs: duration }, grant.state)
  return {
    thought: normalizeThought(args.thought, `虚拟鼠标从 (${from.x}, ${from.y}) 拖拽到 (${to.x}, ${to.y})`),
    dragged: true,
    from: { x: from.x, y: from.y },
    to: { x: to.x, y: to.y },
    button,
    durationMs: duration,
  }
}

/**
 * 虚拟滚轮：只向虚拟光标所在坐标（或显式 x/y）的窗口投递滚轮消息。
 * 符号约定与 robot-ts 一致：deltaY > 0 向上滚，< 0 向下滚；deltaX > 0 向右，< 0 向左。
 * unit='line' 时每单位 120（WHEEL_DELTA），'pixel' 时直接投递像素增量。
 */
export async function scrollMouseAction(args = {}, { load = loadRobotTs, input = defaultVirtualInput() } = {}) {
  const tool = 'vp_mouse_scroll'
  assertSupported(tool, input)
  const grant = captureGrant(tool)

  const { deltaY, deltaX = 0, unit = 'line' } = args
  if (!Number.isFinite(deltaY) || !Number.isFinite(deltaX)) {
    throw new Error(`${tool}: deltaY/deltaX 必须是有限数字，收到 deltaY=${deltaY}, deltaX=${deltaX}`)
  }
  if (deltaY === 0 && deltaX === 0) {
    throw new Error(`${tool}: deltaY 与 deltaX 不能同时为 0`)
  }
  if (unit !== 'line' && unit !== 'pixel') {
    throw new Error(`${tool}: unit 必须是 line 或 pixel，收到 ${unit}`)
  }
  const target = resolveTarget(tool, args, '滚动点')

  const screen = await readPrimaryScreen(load)
  assertInBounds(tool, target, screen, '滚动点')
  await assertGrantStillValid(tool, grant)
  setVirtualMousePosition({ x: target.x, y: target.y, screen, action: tool })

  try {
    await input.scroll({
      x: target.x,
      y: target.y,
      vertical: deltaY,
      horizontal: deltaX,
      unit: unit === 'pixel' ? 1 : 0,
      scaleFactor: screen.scaleFactor,
    })
  } catch (error) {
    logDispatchFailure(tool, grant, error)
  }

  allowInjection(tool, {
    physical: target, vertical: deltaY, horizontal: deltaX, unit,
  }, grant.state)
  return {
    thought: normalizeThought(args.thought, `虚拟鼠标滚动（${deltaY}/${deltaX} ${unit}）`),
    scrolled: true,
    physical: { x: target.x, y: target.y },
    delta: { vertical: deltaY, horizontal: deltaX, unit },
  }
}

/**
 * 在差分区域内部按相对位置虚拟点击：复用 vp_click_relative 的落点校验
 * （相似度 < 95% 直接拒绝），但事件走虚拟鼠标投递，不移动真实指针。
 */
export async function clickRelativeMouseAction(args = {}, { load = loadRobotTs, input = defaultVirtualInput() } = {}) {
  const tool = 'vp_mouse_click_relative'
  assertSupported(tool, input)
  const grant = captureGrant(tool)

  const { shotId, index, xPercent, yPercent, button = 'left', clicks = 1 } = args
  const buttonIndex = parseButton(tool, button)
  const clickCount = parseClicks(tool, clicks)
  const { bbox, localPath, physical } = resolveRelativeTarget({ shotId, index, xPercent, yPercent })
  const target = parsePoint(tool, physical.x, physical.y, '目标')
  const where = `${tool} shot#${shotId} region#${index}`
  const landing = await verifyLanding({ where, bbox, localPath, grant, load, tool })
  assertInBounds(tool, target, landing.screen, '目标')

  await assertGrantStillValid(tool, grant)
  setVirtualMousePosition({
    x: target.x,
    y: target.y,
    screen: { ...landing.screen, scaleFactor: landing.scaleFactor ?? 1 },
    action: tool,
  })

  let response
  try {
    response = await input.click({
      x: target.x,
      y: target.y,
      button: buttonIndex,
      count: clickCount,
      scaleFactor: landing.scaleFactor ?? 1,
    })
  } catch (error) {
    logDispatchFailure(tool, grant, error)
  }

  allowInjection(tool, { physical: target, button, clicks: clickCount, shotId, index }, grant.state)
  return {
    thought: normalizeThought(args.thought, `虚拟鼠标相对点击 shot #${shotId} region #${index}`),
    clicked: true,
    clicks: clickCount,
    shotId,
    index,
    bbox,
    relative: { xPercent, yPercent },
    physical: { x: target.x, y: target.y },
    button,
    landingSimilarity: landing.similarity,
    ...(typeof response?.class === 'string' ? { targetClass: response.class } : {}),
    ...(typeof response?.title === 'string' ? { targetTitle: response.title } : {}),
  }
}
