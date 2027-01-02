// 无障碍树快照存储：vp_a11y_tree 产出的 snapshotId → 节点表 + 原生定位符（locator）。
//
// 只在当前宿主进程内有效（重启后旧 snapshotId 失效，需重新调用 vp_a11y_tree）。
// 保留最近 A11Y_SNAPSHOT_LIMIT 份，超出按插入顺序淘汰最旧的，避免长任务无限增长。

export const A11Y_SNAPSHOT_LIMIT = 30

let snapshots = new Map()
let nextId = 1

/**
 * 保存一份无障碍快照，返回新的 snapshotId（自增整数）。
 * snapshot: { platform, source, options, scaleFactor?, window, nodes, locators }
 */
export function saveA11ySnapshot(snapshot) {
  const id = nextId
  nextId += 1
  snapshots.set(id, { ...snapshot, snapshotId: id, createdAt: Date.now() })
  while (snapshots.size > A11Y_SNAPSHOT_LIMIT) {
    const oldest = snapshots.keys().next().value
    snapshots.delete(oldest)
  }
  return id
}

export function getA11ySnapshot(snapshotId) {
  if (!Number.isInteger(snapshotId)) return undefined
  return snapshots.get(snapshotId)
}

export function _resetA11yStoreForTests() {
  snapshots = new Map()
  nextId = 1
}
