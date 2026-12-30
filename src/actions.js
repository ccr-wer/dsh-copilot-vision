// Vision-Pilot 工具的业务逻辑（宿主无关）。
// 本文件只依赖 robot-ts、node 内置模块与像素比对库（经 ./landing.js 引入 pngjs/pixelmatch），
// 不 import @deepseek-ai/dsh-tools / cordis，
// 因此 test-mvp.mjs 可以直接调用来做回归，不需要 DSH 宿主。

import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { physicalToLogical, relativeToPhysical } from './coords.js'
import { parseKeySpec, resolveUnicodeChar, chooseKeyChannel } from './keys.js'
import { loadRobotTs } from './robot-ts.js'
import { permissionHint, withHint } from './platform.js'
import { checkCanClick, getAuthEpoch, getStatus } from './auth.js'
import { logState } from './audit.js'
import { assertBboxOnScreen, assertLandingMatches, LANDING_MIN_SIMILARITY } from './landing.js'
import { resolveShotsDir } from './paths.js'
import { get, nextShotId, record } from './shot-index.js'
import { getVirtualMouse, renderCursorView } from './virtual-mouse.js'

// 目录解析集中在 src/paths.js（截图与审计日志共用同一个目录）。
// 之前用相对 src/ 的 .vp-shots，tarball 安装后会落进
// node_modules/vision-pilot/.vp-shots —— 用户找不到，重装即丢。

/** 主屏全屏截图，落盘为 PNG。每次调用新建会话，用完即 dispose（MVP 不做会话复用）。 */
export async function screenshotAction({ load = loadRobotTs } = {}) {
  const { Session } = load()
  const session = await Session.create()
  try {
    if (!session.capabilities.canCaptureScreen) {
      throw new Error(
        withHint('当前宿主环境不支持屏幕捕获（canCaptureScreen=false）', permissionHint('capture')),
      )
    }
    const primary = await session.screen.primaryMonitor()
    let img
    try {
      img = await session.screen.captureMonitor(primary.id)
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      throw new Error(withHint(`屏幕捕获失败：${detail}`, permissionHint('capture')))
    }

    const dir = resolveShotsDir()
    await mkdir(dir, { recursive: true })
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    const path = join(dir, `vp-shot-${stamp}.png`)
    await img.savePng(path)

    const { width, height } = primary.physicalBounds.size
    const shotId = nextShotId()
    record(shotId, {
      path,
      width: img.width,
      height: img.height,
      scaleFactor: primary.scaleFactor,
      physicalBounds: { width, height },
    })
    // 虚拟鼠标已定位时，另存一张叠加了虚拟光标的视图文件给模型看；
    // 原始截图逐字节不动，差分/落点校验/归档仍以原始截图为准。
    let cursorPath
    const vm = getVirtualMouse()
    if (vm.positioned) {
      const annotated = join(dir, `vp-shot-${stamp}-cursor.png`)
      if (renderCursorView(path, annotated, vm.physical.x, vm.physical.y)) {
        cursorPath = annotated
      }
    }
    return {
      shotId,
      path,
      width: img.width,
      height: img.height,
      scaleFactor: primary.scaleFactor,
      physicalBounds: { width, height },
      ...(cursorPath !== undefined ? { cursorPath } : {}),
    }
  } finally {
    await session.dispose()
  }
}

/**
 * 旁白归一化：模型给的 thought 原样回显；没给（或只给空白）时用一句默认描述兜底。
 * 旁白是给人看的进度说明，不参与任何判定，所以缺失不该让操作失败。
 */
export function normalizeThought(thought, fallback) {
  if (typeof thought === 'string' && thought.trim() !== '') {
    return thought.trim()
  }
  return fallback
}

const AUTH_HINT =
  "请提示用户按 Shift+Space 开启持续授权，或调用 vp_request_auth(mode='persistent') 申请授权。"

/** 四种注入共用的拒绝路径：先落审计，再抛一句模型能照着做的错误。 */
function denyInjection(tool, gate, extra = {}) {
  const state = getStatus().state
  logState('actionDenied', 'tool', state, state, { tool, reason: gate.reason, ...extra })
  throw new Error(gate.reason === '未授权' ? `未获授权。${AUTH_HINT}` : `${gate.reason}。${AUTH_HINT}`)
}

/** 放行注入后记一笔；不改变授权状态，只留「这一次真的注入了」的证据。 */
export function allowInjection(tool, extra = {}, grantedState = getStatus().state) {
  logState('actionAllowed', 'tool', grantedState, getStatus().state, { tool, ...extra })
}

/** 放行快照：决策时的授权代数与状态，注入前用它做最后一次同步复核。 */
export function captureGrant(tool) {
  const gate = checkCanClick()
  if (!gate.allowed) denyInjection(tool, gate)
  return { epoch: getAuthEpoch(), state: getStatus().state }
}

/**
 * 注入前的最后闸门。动作在放行之后还要建会话、取显示器、换算坐标，这期间人可能已经
 * 按了 Shift+Space。先让出一个微任务，给已排队的撤销回调落地；再做同步复核。
 * 复核通过到 native 调用之间没有 await，JS 单线程保证不会再有授权翻转插进来。
 * 用 epoch 而不是只看 allowed：撤销后又立刻授权也算翻转，旧动作不得继续飞。
 */
export async function assertGrantStillValid(tool, grant) {
  await Promise.resolve()
  if (checkCanClick().allowed && getAuthEpoch() === grant.epoch) return
  const state = getStatus().state
  logState('actionDenied', 'tool', state, state, { tool, reason: '授权已被撤销' })
  throw new Error(`授权已被撤销，动作已中止（${tool}）`)
}

/**
 * 按物理像素坐标点击一次。x/y 来自 vp_screenshot 的图像坐标系；授权闸门先于坐标校验。
 * 授权只认 persistent：unauthorized 直接抛错，不弹卡片、不消费任何东西。
 */
export async function clickAction(args = {}, { load = loadRobotTs } = {}) {
  const { x, y } = args
  const gate = checkCanClick()
  if (!gate.allowed) {
    // 闸门在坐标校验之前，所以这里的 x/y 还没验过；只在确认是数值时才写进审计，
    // 避免把任意入参当成坐标记录。
    denyInjection('vp_click', gate,
      Number.isFinite(x) && Number.isFinite(y) ? { physical: { x, y } } : {})
  }
  const grant = { epoch: getAuthEpoch(), state: getStatus().state }
  const { button = 'left' } = args

  if (!Number.isFinite(x) || !Number.isFinite(y)) {
    throw new Error(`vp_click: x/y 必须是有限数字，收到 x=${x}, y=${y}`)
  }
  if (x < 0 || y < 0) {
    throw new Error(`vp_click: 坐标不能为负数，收到 x=${x}, y=${y}`)
  }

  return await injectClick({ x, y, button, thought: args.thought, tool: 'vp_click', grant }, load)
}

/** 真实注入的共用实现：参数校验、越界检查、换算逻辑坐标、移动并点击。 */
async function injectClick({ x, y, button = 'left', thought, tool, grant }, load = loadRobotTs) {
  const { Session, MouseButton } = load()
  const buttons = {
    left: MouseButton.Left,
    right: MouseButton.Right,
    middle: MouseButton.Middle,
  }
  if (!Object.hasOwn(buttons, button)) {
    throw new Error(`vp_click: button 必须是 left|right|middle，收到 ${button}`)
  }

  const session = await Session.create()
  try {
    if (!session.capabilities.canInjectMouse) {
      throw new Error('当前宿主环境不支持鼠标注入（canInjectMouse=false）')
    }
    if (!session.capabilities.canWarpCursor) {
      throw new Error(
        withHint('当前后端不支持绝对光标定位（canWarpCursor=false），无法按坐标落点', permissionHint('absolutePointer')),
      )
    }
    const primary = await session.screen.primaryMonitor()
    const { width, height } = primary.physicalBounds.size

    if (x >= width || y >= height) {
      throw new Error(
        `vp_click: 物理坐标 (${x}, ${y}) 超出主屏范围 ` +
        `0 <= x < ${width}, 0 <= y < ${height}（越界不会被静默夹到边界）`,
      )
    }

    const logical = physicalToLogical({ x, y }, primary.scaleFactor)
    await assertGrantStillValid(tool, grant)
    await session.mouse.move(logical)
    // 移动本身已是一次注入；点击前再复核一次，撤销发生在 move 期间就停在这里。
    await assertGrantStillValid(tool, grant)
    await session.mouse.click(buttons[button])
    allowInjection(tool, { physical: { x, y }, button }, grant.state)

    return {
      thought: normalizeThought(thought, `点击屏幕物理坐标 (${x}, ${y})`),
      clicked: true,
      physical: { x, y },
      logical,
      button,
    }
  } finally {
    await session.dispose()
  }
}

/** 每块注入的码点数：块边界就是急停的检查点，越大越省切换开销、撤销响应越粗。 */
export const TYPE_CHUNK_SIZE = 40

/**
 * 按 Unicode 码点切分文本。
 * 不能用 text.slice(i, i + 40)：那只按 UTF-16 码元计数，会把代理对（emoji、
 * 扩展区汉字）从中间劈开，注入出两个孤立代理项。Array.from 按码点迭代，
 * 每个 emoji 计数为 1 且永远完整落在一块里。
 */
export function chunkText(text, size = TYPE_CHUNK_SIZE) {
  const points = Array.from(text)
  const chunks = []
  for (let i = 0; i < points.length; i += size) {
    chunks.push(points.slice(i, i + size).join(''))
  }
  return chunks
}

/**
 * 在当前焦点位置输入文本。绝对不包含回车：回车只能由 vp_key 单独触发。
 *
 * 授权与鼠标完全一致：persistent 直接放行，unauthorized 直接拦截。
 * V1.3 取消了键盘独立通道——单次确认卡片会把焦点抢回 DSH，注入反而落错窗口。
 *
 * 整段一次 typeText 时，人按 Shift+Space 后剩余字符仍会打完；改为按块注入，
 * 每块前复核一次授权，撤销最多让已开始的那一块落字，不会把全文继续倒完。
 */
export async function typeAction(args = {}, { load = loadRobotTs } = {}) {
  const grant = captureGrant('vp_type')

  const { text } = args
  if (typeof text !== 'string' || text.length === 0) {
    throw new Error(`vp_type: text 必须是非空字符串，收到 ${typeof text === 'string' ? '空串' : typeof text}`)
  }

  const chunks = chunkText(text)
  const { Session } = load()
  const session = await Session.create()
  try {
    if (!session.capabilities.canInjectKeyboard) {
      throw new Error('当前宿主环境不支持键盘注入（canInjectKeyboard=false）')
    }
    if (!session.capabilities.canTypeUnicode) {
      throw new Error('当前宿主环境不支持 Unicode 文本注入（canTypeUnicode=false）')
    }
    // robot-ts 的 typeText 走 KEYEVENTF_UNICODE 直接注入码点，与键盘布局无关，
    // 中文/emoji 都能原样打出来，不需要剪贴板中转。
    for (const chunk of chunks) {
      await assertGrantStillValid('vp_type', grant)
      await session.keyboard.typeText(chunk)
    }
    allowInjection('vp_type', { chars: text.length, chunks: chunks.length }, grant.state)
    return {
      typed: text,
      method: 'unicode',
      chars: text.length,
    }
  } finally {
    await session.dispose()
  }
}

/**
 * 只解析按键写法，不碰屏幕、不碰授权。
 * 供宿主层在真正注入前提前报错，键名写错不该走到会话创建。
 */
export function describeKeySpec(key) {
  const { Key, Modifier } = loadRobotTs()
  const spec = parseKeySpec(key, Key, Modifier)
  if (!Object.values(Key).includes(spec.code)) {
    throw new Error(`vp_key: 键码 ${spec.code} 不在 robot-ts 的键表里（上游键表可能已变更）`)
  }
  return spec
}

/**
 * 发送一次按键或组合键（如 enter / tab / esc / ctrl+c）。
 * 授权闸门与 vp_type 完全相同：persistent 直接放行，unauthorized 直接拦截。
 *
 * 注入通道按能力位分流：
 *   - 无修饰键的字符键（字母/数字/符号）→ Unicode 直注。扫描码通道会经过系统输入法，
 *     Windows 中文输入法实测会吞掉字母键（按下不落字，下一次 Enter 才吐幽灵字符）、
 *     把引号改成中文弯引号；macOS 未复测，同规则保留（Unicode 直注两端都绕开输入法）。
 *   - 其余（控制键、space、带 ctrl/alt/meta 的组合键）→ 真实扫描码，
 *     这样组合键语义是真的（Ctrl+V 实测能粘上），space 也能激活聚焦的按钮。
 *   - 后端声明 canTypeUnicode=false 时，字符键退回扫描码而不是直接报错。
 */
export async function keyAction(args = {}) {
  const grant = captureGrant('vp_key')

  const { key } = args
  const { Session, Key, Modifier } = loadRobotTs()
  const spec = parseKeySpec(key, Key, Modifier)
  const unicodeChar = resolveUnicodeChar(spec)

  const session = await Session.create()
  try {
    if (!session.capabilities.canInjectKeyboard) {
      throw new Error('当前宿主环境不支持键盘注入（canInjectKeyboard=false）')
    }
    if (!Object.values(Key).includes(spec.code)) {
      throw new Error(`vp_key: 键码 ${spec.code} 不在 robot-ts 的键表里（上游键表可能已变更）`)
    }
    // 后端不支持 Unicode 直注时退回扫描码，而不是让字符键整体报错。
    const channel = chooseKeyChannel(unicodeChar, session.capabilities)
    await assertGrantStillValid('vp_key', grant)
    if (channel === 'unicode') {
      await session.keyboard.typeChar(unicodeChar.codePointAt(0))
    } else {
      await session.keyboard.tap(spec.code, spec.modifiers)
    }
    allowInjection('vp_key', { key: spec.spec }, grant.state)
    return {
      key: spec.spec,
      keyName: spec.keyName,
      modifiers: spec.modifiers,
      method: channel,
    }
  } finally {
    await session.dispose()
  }
}

/**
 * 把「shotId + 1-based region 序号 + 相对百分比」解析成全局物理坐标。
 * 只查索引与做算数，不碰屏幕、不碰授权，所以可以被测试直接调用。
 */
export function resolveRelativeTarget({ shotId, index, xPercent, yPercent }) {
  if (!Number.isInteger(shotId)) {
    throw new Error(`vp_click_relative: shotId 必须是整数，收到 ${shotId}`)
  }
  if (!Number.isInteger(index) || index < 1) {
    throw new Error(`vp_click_relative: index 必须是 >=1 的整数（1-based），收到 ${index}`)
  }
  const meta = get(shotId)
  if (meta === undefined) {
    throw new Error(`vp_click_relative: shotId ${shotId} 不存在，可先用 vp_screenshot 或 vp_screenshot_diff 生成`)
  }
  if (!Array.isArray(meta.regions) || meta.regions.length === 0) {
    throw new Error(
      `vp_click_relative: shotId ${shotId} 没有差分区域；只有 vp_screenshot_diff / vp_wait_change ` +
      '产出的 currentShotId 才能相对点击（普通 vp_screenshot 没有 region）',
    )
  }
  if (index > meta.regions.length) {
    throw new Error(
      `vp_click_relative: index ${index} 超出范围，shotId ${shotId} 只有 ${meta.regions.length} 个区域（1..${meta.regions.length}）`,
    )
  }
  const region = meta.regions[index - 1]
  return {
    bbox: region.bbox,
    // 落点校验的参照物：diff 当时把这个区域从「变化后的当前图」裁出来存成 localPath，
    // 也就是模型当时看到的样子，正好是「屏幕现在还是不是这样」的正确比对基准。
    localPath: region.localPath,
    physical: relativeToPhysical(region.bbox, xPercent, yPercent),
  }
}

/**
 * 按 bbox 现截一小块当前画面，返回 RGBA 与当前屏幕尺寸。
 * 走的是 screen.capture(region) —— captureMonitor 本身就是 capture(primary.physicalBounds)，
 * 所以与「全屏截图后裁剪」同一条 native 路径，实测逐字节相同，但只花约 1/3 时间，
 * 而且不落盘、不占 shotId：全屏 vp-shot-* 是永久证据链，校验这种一次性中间产物不该写进去。
 * 授权闸门与注入一致：先过 canCaptureScreen，越界在截之前就用与校验函数同一份判据报错。
 */
async function captureLandingPatch({ bbox, where }, { load = loadRobotTs } = {}) {
  const { Session } = load()
  const session = await Session.create()
  try {
    if (!session.capabilities.canCaptureScreen) {
      throw new Error(
        withHint(`${where}: 宿主环境不支持屏幕捕获（canCaptureScreen=false），无法校验落点`, permissionHint('capture')),
      )
    }
    const primary = await session.screen.primaryMonitor()
    const screen = primary.physicalBounds.size
    assertBboxOnScreen(bbox, screen, where)
    let img
    try {
      img = await session.screen.capture({
        origin: { x: bbox.x, y: bbox.y },
        size: { width: bbox.width, height: bbox.height },
      })
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      throw new Error(withHint(`${where}: 落点校验截图失败：${detail}`, permissionHint('capture')))
    }
    return { data: img.toBuffer(), screen, scaleFactor: primary.scaleFactor }
  } finally {
    await session.dispose()
  }
}

/**
 * 在差分区域内部按相对位置点击。顺序：授权 → 参数合法性 → 落点校验 → 越界 → 注入。
 * 落点校验排在索引解析之后、injectClick 之前：它要多截一次图、多等几个 await，
 * 但 injectClick 内部的「最后一次复核到 native 调用之间没有 await」不受影响，
 * 撤销发生在校验期间时会由它自己的 assertGrantStillValid 拦住。
 * 校验不通过（含截不了图、参照图已被清理、bbox 出界）一律拒绝点击：fail-closed。
 */
export async function clickRelativeAction(args = {}, { load = loadRobotTs } = {}) {
  const grant = captureGrant('vp_click_relative')

  const { shotId, index, xPercent, yPercent, button = 'left' } = args
  const { bbox, localPath, physical } = resolveRelativeTarget({ shotId, index, xPercent, yPercent })
  const where = `vp_click_relative shot#${shotId} region#${index}`
  const landing = await verifyLanding({ where, bbox, localPath, grant, load, tool: 'vp_click_relative' })

  const clicked = await injectClick({
    x: physical.x,
    y: physical.y,
    button,
    thought: args.thought,
    tool: 'vp_click_relative',
    grant,
  }, load)
  return {
    thought: clicked.thought,
    clicked: true,
    shotId,
    index,
    bbox,
    relative: { xPercent, yPercent },
    physical: clicked.physical,
    logical: clicked.logical,
    button: clicked.button,
    landingSimilarity: landing.similarity,
  }
}

/** 校验结果单独留痕：通过记 landingChecked（含相似度），拒绝记 landingDenied（区分原因）。 */
export async function verifyLanding({ where, bbox, localPath, grant, load, tool = 'vp_click_relative' }) {
  let patch
  try {
    patch = await captureLandingPatch({ bbox, where }, { load })
  } catch (error) {
    logState('landingDenied', 'tool', grant.state, getStatus().state, {
      tool, reason: '无法校验', detail: error.message,
    })
    throw error
  }
  try {
    const result = assertLandingMatches({
      where, localPath, bbox, freshData: patch.data, screen: patch.screen,
    })
    logState('landingChecked', 'tool', grant.state, getStatus().state, {
      tool, similarity: +result.similarity.toFixed(6),
      changed: result.changed, total: result.total, min: LANDING_MIN_SIMILARITY,
    })
    return { ...result, screen: patch.screen, scaleFactor: patch.scaleFactor }
  } catch (error) {
    logState('landingDenied', 'tool', grant.state, getStatus().state, {
      tool, reason: '落点已变化', detail: error.message,
    })
    throw error
  }
}
