// 无障碍树差分与语义等待（vp_a11y_diff / vp_wait_a11y_change）。
//
// 与像素差分（vp_screenshot_diff / vp_wait_change）互补：
//   像素告诉你「哪里变了」，语义树告诉你「什么控件出现了/消失了/改了什么」。
//
// 节点身份键：优先用平台提供的稳定定位符（Windows RuntimeId、macOS pid+windowIndex+path、
// Linux path），保证同一棵树跨快照能对齐；缺定位符时退回序号。
//
// 只读：不需要授权、不产生系统输入、不调用 robot-ts。

import { captureA11ySnapshot } from './a11y.js'
import { getA11ySnapshot, saveA11ySnapshot } from './a11y-store.js'

export const A11Y_WAIT_DEFAULT_TIMEOUT_MS = 3000
export const A11Y_WAIT_MAX_TIMEOUT_MS = 30000
export const A11Y_WAIT_DEFAULT_INTERVAL_MS = 250
export const A11Y_WAIT_MIN_INTERVAL_MS = 50

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function nodeKey(snapshot, node, index) {
  const loc = snapshot.locators?.[node.ref]
  if (snapshot.platform === 'win32' && loc !== undefined) {
    if (Array.isArray(loc.runtimeId) && loc.runtimeId.length > 0) return `rid:${loc.runtimeId.join(',')}`
    if (Array.isArray(loc.path)) return `path:${loc.path.join(',')}`
  }
  if (snapshot.platform === 'darwin' && loc !== undefined) {
    return `d:${loc.pid}:${loc.windowIndex}:${(loc.path ?? []).join(',')}`
  }
  if (snapshot.platform === 'linux' && loc !== undefined) {
    return `l:${(loc.path ?? []).join(',')}`
  }
  return `idx:${index}`
}

function fieldString(node, field) {
  if (field === 'bounds') {
    const b = node.bounds
    return b === undefined ? '' : `${b.x},${b.y},${b.width},${b.height}`
  }
  if (field === 'enabled') return node.enabled === false ? 'false' : 'true'
  if (field === 'focused') return node.focused === true ? 'true' : 'false'
  if (field === 'value') return typeof node.value === 'string' ? node.value : ''
  if (field === 'automationId') return typeof node.automationId === 'string' ? node.automationId : ''
  return typeof node[field] === 'string' ? node[field] : ''
}

const COMPARE_FIELDS = ['role', 'name', 'value', 'automationId', 'enabled', 'focused', 'bounds']

function summarizeNode(node) {
  return {
    ref: node.ref,
    depth: node.depth,
    role: node.role,
    name: node.name,
    ...(typeof node.value === 'string' && node.value !== '' ? { value: node.value } : {}),
    ...(node.bounds !== undefined ? { bounds: node.bounds } : {}),
    ...(node.center !== undefined ? { center: node.center } : {}),
  }
}

/**
 * 对比两份无障碍快照（baseline vs current）。纯函数，不碰平台。
 * 返回 { changed, summary, added, removed, changedNodes, windowChanges }。
 */
export function diffA11ySnapshots(baseline, current) {
  const baseEntries = baseline.nodes.map((node, index) => ({ key: nodeKey(baseline, node, index), node }))
  const curEntries = current.nodes.map((node, index) => ({ key: nodeKey(current, node, index), node }))
  const baseMap = new Map()
  for (const entry of baseEntries) {
    if (!baseMap.has(entry.key)) baseMap.set(entry.key, entry)
  }
  const currentKeys = new Set(curEntries.map((entry) => entry.key))

  const added = []
  const changedNodes = []
  for (const entry of curEntries) {
    const old = baseMap.get(entry.key)
    if (old === undefined) {
      added.push(summarizeNode(entry.node))
      continue
    }
    const changes = []
    for (const field of COMPARE_FIELDS) {
      const from = fieldString(old.node, field)
      const to = fieldString(entry.node, field)
      if (from !== to) changes.push({ field, from, to })
    }
    if (changes.length > 0) {
      changedNodes.push({
        ref: entry.node.ref,
        oldRef: old.node.ref,
        depth: entry.node.depth,
        role: entry.node.role,
        name: entry.node.name,
        changes,
      })
    }
  }

  const removed = []
  for (const entry of baseEntries) {
    if (!currentKeys.has(entry.key)) removed.push(summarizeNode(entry.node))
  }

  const windowChanges = []
  for (const field of ['title', 'className']) {
    const from = String(baseline.window?.[field] ?? '')
    const to = String(current.window?.[field] ?? '')
    if (from !== to) windowChanges.push({ field, from, to })
  }
  const wb = baseline.window?.bounds
  const wc = current.window?.bounds
  if (wb !== undefined && wc !== undefined) {
    const from = `${wb.x},${wb.y},${wb.width},${wb.height}`
    const to = `${wc.x},${wc.y},${wc.width},${wc.height}`
    if (from !== to) windowChanges.push({ field: 'bounds', from, to })
  }

  return {
    changed: added.length + removed.length + changedNodes.length + windowChanges.length > 0,
    summary: { added: added.length, removed: removed.length, changed: changedNodes.length },
    added,
    removed,
    changedNodes,
    windowChanges,
  }
}

/** 立即再抓一份快照并与 baseline 对比；current 快照会保存并返回 currentSnapshotId。 */
export async function a11yDiffAction(args = {}, { capture = captureA11ySnapshot } = {}) {
  const tool = 'vp_a11y_diff'
  const baselineId = args.baseline
  if (!Number.isInteger(baselineId)) {
    throw new Error(`${tool}: baseline 必须是 vp_a11y_tree 返回的 snapshotId（整数），收到 ${baselineId}`)
  }
  const baseline = getA11ySnapshot(baselineId)
  if (baseline === undefined) {
    throw new Error(`${tool}: baseline snapshotId ${baselineId} 不存在或已过期，请先调用 vp_a11y_tree`)
  }
  const { snapshot: current, result } = await capture(baseline.options, { scaleFactor: baseline.scaleFactor })
  const diff = diffA11ySnapshots(baseline, current)
  const currentSnapshotId = saveA11ySnapshot(current)
  return {
    baseline: baselineId,
    currentSnapshotId,
    platform: result.platform,
    source: result.source,
    window: result.window,
    ...diff,
  }
}

/**
 * 轮询无障碍树，直到与 baseline 出现语义差异或超时。
 * 超时不保存当前快照（不消耗 snapshotId）；检测到变化时保存当前快照并返回 currentSnapshotId。
 */
export async function waitA11yChangeAction(
  args = {},
  { capture = captureA11ySnapshot, sleepFn = sleep, now = Date.now } = {},
) {
  const tool = 'vp_wait_a11y_change'
  const baselineId = args.baseline
  if (!Number.isInteger(baselineId)) {
    throw new Error(`${tool}: baseline 必须是 vp_a11y_tree 返回的 snapshotId（整数），收到 ${baselineId}`)
  }
  const timeoutMs = args.timeoutMs ?? A11Y_WAIT_DEFAULT_TIMEOUT_MS
  if (!Number.isFinite(timeoutMs) || timeoutMs < 0 || timeoutMs > A11Y_WAIT_MAX_TIMEOUT_MS) {
    throw new Error(`${tool}: timeoutMs 必须是 0~${A11Y_WAIT_MAX_TIMEOUT_MS} 的数字，收到 ${timeoutMs}`)
  }
  const pollIntervalMs = args.pollIntervalMs ?? A11Y_WAIT_DEFAULT_INTERVAL_MS
  if (!Number.isFinite(pollIntervalMs) || pollIntervalMs < A11Y_WAIT_MIN_INTERVAL_MS) {
    throw new Error(`${tool}: pollIntervalMs 必须 >= ${A11Y_WAIT_MIN_INTERVAL_MS}，收到 ${pollIntervalMs}`)
  }
  const baseline = getA11ySnapshot(baselineId)
  if (baseline === undefined) {
    throw new Error(`${tool}: baseline snapshotId ${baselineId} 不存在或已过期，请先调用 vp_a11y_tree`)
  }

  const startedAt = now()
  let platform = baseline.platform
  let source = baseline.source
  for (;;) {
    const { snapshot: current, result } = await capture(baseline.options, { scaleFactor: baseline.scaleFactor })
    platform = result.platform
    source = result.source
    const diff = diffA11ySnapshots(baseline, current)
    const waitedMs = now() - startedAt
    if (diff.changed) {
      const currentSnapshotId = saveA11ySnapshot(current)
      return {
        changed: true,
        waitedMs,
        timeout: false,
        baseline: baselineId,
        currentSnapshotId,
        platform,
        source,
        window: result.window,
        ...diff,
      }
    }
    if (waitedMs >= timeoutMs) {
      return {
        changed: false,
        waitedMs,
        timeout: true,
        baseline: baselineId,
        platform,
        source,
        summary: { added: 0, removed: 0, changed: 0 },
        added: [],
        removed: [],
        changedNodes: [],
        windowChanges: [],
      }
    }
    const remaining = timeoutMs - waitedMs
    await sleepFn(Math.min(pollIntervalMs, remaining))
  }
}
