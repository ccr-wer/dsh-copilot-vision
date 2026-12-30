// 虚拟鼠标：插件内部自己的光标状态 + 截图叠加渲染。
//
// 与真实鼠标（robot-ts 的 Session.mouse）完全独立：
//   - 虚拟光标的位置只存在这里，vp_mouse_move 只改状态，不碰系统光标；
//   - vp_mouse_click / drag / scroll 走 virtual-input.js 的窗口消息投递，
//     按虚拟光标坐标把事件发给目标窗口，同样不移动用户的真实指针；
//   - 截图（vp_screenshot）额外产出一张 var cursorPath 叠加视图，箭头尖端就是虚拟光标位置。
//
// 本文件只依赖 pngjs 与 node 内置模块，不 import robot-ts，可被测试直接调用。

import { readFileSync, writeFileSync } from 'node:fs'
import { PNG } from 'pngjs'

// 指针形状：经典箭头，尖端在 (0,0)，向右下展开。相对坐标（物理像素）。
export const VIRTUAL_CURSOR_POINTS = [
  [0, 0], [0, 23], [6, 18], [10, 27], [14, 25], [10, 16], [18, 16],
]
const ARROW_MAX_X = Math.max(...VIRTUAL_CURSOR_POINTS.map((p) => p[0]))
const ARROW_MAX_Y = Math.max(...VIRTUAL_CURSOR_POINTS.map((p) => p[1]))

const state = {
  x: null,
  y: null,
  screen: null,
  lastAction: null,
}

/** 当前虚拟鼠标快照（只读）。positioned=false 时没有 physical 字段。 */
export function getVirtualMouse() {
  const positioned = Number.isFinite(state.x) && Number.isFinite(state.y)
  return {
    positioned,
    ...(positioned ? { physical: { x: state.x, y: state.y } } : {}),
    ...(state.screen !== null ? { screen: { ...state.screen } } : {}),
    ...(state.lastAction !== null ? { lastAction: state.lastAction } : {}),
  }
}

/**
 * 更新虚拟光标位置。screen 是最近一次确认的主屏几何 {width, height, scaleFactor}；
 * 不传则沿用已有几何。坐标按物理像素四舍五入成整数（与截图像素格对齐）。
 */
export function setVirtualMousePosition({ x, y, screen, action } = {}) {
  if (!Number.isFinite(x) || !Number.isFinite(y)) {
    throw new Error(`setVirtualMousePosition: x/y 必须是有限数字，收到 x=${x}, y=${y}`)
  }
  state.x = Math.round(x)
  state.y = Math.round(y)
  if (screen !== undefined && screen !== null) {
    state.screen = {
      width: screen.width,
      height: screen.height,
      scaleFactor: screen.scaleFactor,
    }
  }
  if (typeof action === 'string' && action !== '') state.lastAction = action
  return getVirtualMouse()
}

/** 清空虚拟鼠标状态（测试用，或未来需要"收起虚拟鼠标"时调用）。 */
export function resetVirtualMouse() {
  state.x = null
  state.y = null
  state.screen = null
  state.lastAction = null
}

/** 射线法判断点是否在多边形内（连续坐标，调用方传像素中心）。 */
function pointInPolygon(px, py, points) {
  let inside = false
  for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
    const xi = points[i][0]
    const yi = points[i][1]
    const xj = points[j][0]
    const yj = points[j][1]
    if (((yi > py) !== (yj > py)) && (px < ((xj - xi) * (py - yi)) / (yj - yi) + xi)) {
      inside = !inside
    }
  }
  return inside
}

/**
 * 在 pngjs PNG 对象上原地画虚拟光标（白色箭头 + 1px 黑色描边 + 红色尖端锚点）。
 * 越界部分自动裁掉（光标贴着屏幕右/下边缘也不会抛错）。返回实际着色的像素数。
 */
export function drawVirtualCursor(png, x, y) {
  if (png === null || typeof png !== 'object' || !png.data || !Number.isFinite(png.width) || !Number.isFinite(png.height)) {
    throw new Error('drawVirtualCursor: 需要 pngjs PNG 对象（{ width, height, data }）')
  }
  if (!Number.isFinite(x) || !Number.isFinite(y)) {
    throw new Error(`drawVirtualCursor: x/y 必须是有限数字，收到 x=${x}, y=${y}`)
  }
  const tipX = Math.round(x)
  const tipY = Math.round(y)
  let painted = 0
  for (let py = 0; py <= ARROW_MAX_Y + 1; py++) {
    for (let px = 0; px <= ARROW_MAX_X + 1; px++) {
      const cx = px + 0.5
      const cy = py + 0.5
      if (!pointInPolygon(cx, cy, VIRTUAL_CURSOR_POINTS)) continue
      const outline =
        !pointInPolygon(cx - 1, cy, VIRTUAL_CURSOR_POINTS) ||
        !pointInPolygon(cx + 1, cy, VIRTUAL_CURSOR_POINTS) ||
        !pointInPolygon(cx, cy - 1, VIRTUAL_CURSOR_POINTS) ||
        !pointInPolygon(cx, cy + 1, VIRTUAL_CURSOR_POINTS)
      const gx = tipX + px
      const gy = tipY + py
      if (gx < 0 || gy < 0 || gx >= png.width || gy >= png.height) continue
      const i = (gy * png.width + gx) * 4
      if (px <= 1 && py <= 1) {
        // 尖端 2x2 红色锚点：精确标出点击坐标，不抢箭头形状的辨识度。
        png.data[i] = 255
        png.data[i + 1] = 45
        png.data[i + 2] = 85
      } else if (outline) {
        png.data[i] = 0
        png.data[i + 1] = 0
        png.data[i + 2] = 0
      } else {
        png.data[i] = 255
        png.data[i + 1] = 255
        png.data[i + 2] = 255
      }
      png.data[i + 3] = 255
      painted++
    }
  }
  return painted
}

/**
 * 读取原始截图，叠加虚拟光标后另存为独立视图文件（原始截图逐字节不动，
 * 差分/落点校验仍基于原始截图）。光标落在画面外时不生成，返回 false。
 */
export function renderCursorView(rawPath, outPath, x, y) {
  if (!Number.isFinite(x) || !Number.isFinite(y)) return false
  const png = PNG.sync.read(readFileSync(rawPath))
  if (x < 0 || y < 0 || x >= png.width || y >= png.height) return false
  drawVirtualCursor(png, x, y)
  writeFileSync(outPath, PNG.sync.write(png))
  return true
}
