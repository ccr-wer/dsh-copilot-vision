// 无障碍元素动作（vp_a11y_action）：按 snapshotId + ref 用原生无障碍接口操作元素。
//
// 流程：参数校验 → 授权闸门（persistent）→ 原生动作（UIA Pattern / AX Action / AT-SPI Action）
//      → 原生失败且属于可点击兜底的动作时，自动回退虚拟鼠标点击节点 center。
//
// 原生动作与虚拟鼠标都失败时只报错，不会自动切到真实鼠标（真实鼠标降级由模型在 thought 中说明后
// 改用 vp_click / vp_click_relative，见 AGENT_PROTOCOL）。

import { captureGrant, assertGrantStillValid, allowInjection, normalizeThought } from './actions.js'
import { getA11ySnapshot } from './a11y-store.js'
import { performA11yNativeAction } from './a11y.js'
import { getStatus } from './auth.js'
import { logState } from './audit.js'
import { isVirtualInputSupported, virtualClick } from './virtual-input.js'

export const A11Y_ACTION_LIST = [
  'invoke',
  'set_value',
  'toggle',
  'expand',
  'collapse',
  'select',
  'focus',
  'scroll_into_view',
]

// 原生 Pattern/Action 不可用时，哪些动作可以退化为「虚拟鼠标点 center」。
// set_value / scroll_into_view 不做点击兜底（点一下并不能等价于设值或滚动到可见）。
const FALLBACK_CLICK_ACTIONS = new Set(['invoke', 'toggle', 'select', 'expand', 'collapse', 'focus'])

function defaultInput() {
  return {
    supported: isVirtualInputSupported(),
    click: virtualClick,
  }
}

export async function a11yActionAction(args = {}, { input = defaultInput(), native: nativePerformer = performA11yNativeAction } = {}) {
  const tool = 'vp_a11y_action'
  const { snapshotId, ref, action } = args
  if (!Number.isInteger(snapshotId)) {
    throw new Error(`${tool}: snapshotId 必须是整数，收到 ${snapshotId}`)
  }
  if (typeof ref !== 'string' || ref === '') {
    throw new Error(`${tool}: ref 必须是非空字符串（例如 e3）`)
  }
  if (!A11Y_ACTION_LIST.includes(action)) {
    throw new Error(`${tool}: action 必须是 ${A11Y_ACTION_LIST.join('|')}，收到 ${action}`)
  }
  if (action === 'set_value' && typeof args.value !== 'string') {
    throw new Error(`${tool}: action=set_value 时 value 必须是字符串`)
  }

  const snapshot = getA11ySnapshot(snapshotId)
  if (snapshot === undefined) {
    throw new Error(
      `${tool}: snapshotId ${snapshotId} 不存在或已过期（只保留最近 30 份快照），请重新调用 vp_a11y_tree`,
    )
  }
  const node = snapshot.nodes.find((item) => item.ref === ref)
  const locator = snapshot.locators?.[ref]
  if (node === undefined || locator === undefined) {
    throw new Error(
      `${tool}: snapshot #${snapshotId} 中没有 ref ${ref}（有效范围 e1..e${snapshot.nodes.length}）`,
    )
  }

  const grant = captureGrant(tool)
  await assertGrantStillValid(tool, grant)

  const value = typeof args.value === 'string' ? args.value : ''
  let native = { ok: false, error: 'native action failed' }
  try {
    native = await nativePerformer({ snapshot, locator, action, value })
  } catch (error) {
    native = { ok: false, error: error instanceof Error ? error.message : String(error) }
  }

  if (native.ok === true) {
    allowInjection(tool, { snapshotId, ref, action, method: 'a11y' }, grant.state)
    return {
      thought: normalizeThought(args.thought, `对 ${ref} 执行 ${action}`),
      performed: true,
      snapshotId,
      ref,
      action,
      method: 'a11y',
      role: node.role,
      name: node.name,
      ...(action === 'set_value' ? { value } : {}),
    }
  }

  const nativeError = native.error ?? 'native action failed'
  if (!FALLBACK_CLICK_ACTIONS.has(action) || node.center === undefined) {
    logState('actionDenied', 'tool', grant.state, getStatus().state, {
      tool, reason: '无障碍操作失败', action, ref, detail: nativeError,
    })
    const advice = action === 'set_value'
      ? '可改用 vp_mouse_click 点击元素后用 vp_type / vp_key 输入。'
      : node.center === undefined
        ? '该节点没有可点击面积（无 center），请重新读取 vp_a11y_tree。'
        : '请重新读取 vp_a11y_tree 后再试。'
    throw new Error(`${tool}: 原生无障碍操作失败（${nativeError}）。${advice}`)
  }

  if (!input.supported) {
    logState('actionDenied', 'tool', grant.state, getStatus().state, {
      tool, reason: '无障碍操作失败且虚拟鼠标不可用', action, ref, detail: nativeError,
    })
    throw new Error(
      `${tool}: 原生无障碍操作失败（${nativeError}），且当前平台/会话不支持虚拟鼠标兜底。` +
      '请重新读取 vp_a11y_tree，或改用真实鼠标降级工具。',
    )
  }

  // 原生失败 → 回退虚拟鼠标点击 center。
  await assertGrantStillValid(tool, grant)
  try {
    await input.click({
      x: node.center.x,
      y: node.center.y,
      button: 0,
      count: 1,
      scaleFactor: snapshot.scaleFactor ?? 1,
    })
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    logState('actionDenied', 'tool', grant.state, getStatus().state, {
      tool, reason: '虚拟鼠标兜底失败', action, ref, detail,
    })
    throw new Error(`${tool}: 原生无障碍操作失败（${nativeError}），虚拟鼠标兜底点击也失败：${detail}`)
  }

  allowInjection(tool, { snapshotId, ref, action, method: 'virtual_mouse', fallbackReason: nativeError }, grant.state)
  return {
    thought: normalizeThought(args.thought, `对 ${ref} 执行 ${action}（虚拟鼠标兜底）`),
    performed: true,
    snapshotId,
    ref,
    action,
    method: 'virtual_mouse',
    fallbackReason: nativeError,
    physical: node.center,
    button: 'left',
    role: node.role,
    name: node.name,
  }
}
