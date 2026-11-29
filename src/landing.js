// 落点校验：真实点击之前，按当初的 bbox 再截一次局部图，与该区域落盘的 localPath 逐像素比对。
// vp_click_relative 点的是「历史截图上算出来的 bbox」，页面一旦滚动或重排，旧 bbox 就不再指向
// 模型看到的那个控件。本模块把这件事从「靠模型自觉」变成「机制上拦住」。
//
// 判据是 1 - 差异像素/总像素（与 diff.js 同一套 pixelmatch 用法，threshold 0.1 + diffMask）。
// 本机实测（1920x1200@1.25，Windows SendInput 后端）决定了阈值落在 0.95：
//   - 静态屏幕隔 3 秒连拍同一区域（当时屏幕有内容）：差异恰好 0 像素，similarity = 1.0000
//     —— 不存在需要对抗的采样噪声，任何非零差异都意味着画面真的动了；
//   - 把系统光标移进区域 vs 移走：pixelmatch 判定差异仍为 0（一台 Windows 上逐字节 0 变化，
//     另一处 taskbar 上有 26% 像素微变但平均幅值仅 4.7/255，全被 threshold 0.1 的抗锯齿判据吃掉）。
//     即便某些宿主真的把光标画进位图，最坏结果也只是误拒、让模型重截一次，不会放过一次错点。
//   - 历史 localPath vs 同 shot 同 bbox 重裁：208 例全部恰好 1.0000，参照物与裁剪链路自洽；
//   - 跨截图同 bbox（界面确实变了）：20 例 similarity 全在 0.0000~0.1970；
//   - 同图错位裁剪（滚动代理）：1 像素即 0.8946，3 像素 0.8071。
// 「没变」恰好是 1.0，「变了」最多 0.2，0.95 落在一条实测空带里。
// 取向是低漏放、可误拒：多截一次图只是多一轮调用，按错坐标点下去可能不可逆。
// 本文件只依赖 pngjs/pixelmatch 与 node 内置模块，不碰 robot-ts 也不碰授权，可被测试直接调用。
import { existsSync, readFileSync } from 'node:fs'
import { PNG } from 'pngjs'
import pixelmatch from 'pixelmatch'

export const LANDING_PIXELMATCH_THRESHOLD = 0.1
export const LANDING_MIN_SIMILARITY = 0.95

/** 拒绝点击时给模型的统一指引：原样重试不会变好，必须重新定位。 */
export const LANDING_RELOCATE = '请重新截图定位'
/** 相似度不足专用（「变了」是实测出来的结论）；其余拒绝分支只说「校验做不成」，不谎报原因。 */
export const LANDING_REFUSE_HINT = `目标区域已发生位移或变化，${LANDING_RELOCATE}`

/** bbox 是否还整体落在当前屏幕内。超出即说明分辨率/缩放变了，旧坐标系整体不可信。 */
export function assertBboxOnScreen(bbox, screen, where) {
  if (screen === undefined || screen === null || !Number.isFinite(screen.width) || !Number.isFinite(screen.height)) {
    throw new Error(`${where}: 校验落点需要当前屏幕尺寸，收到 ${JSON.stringify(screen)}`)
  }
  if (bbox.x + bbox.width > screen.width || bbox.y + bbox.height > screen.height) {
    throw new Error(
      `${where}: bbox (${bbox.x}, ${bbox.y}) ${bbox.width}x${bbox.height} 已超出当前屏幕 ` +
      `${screen.width}x${screen.height}（分辨率或缩放变了，旧坐标系不可用）。${LANDING_RELOCATE}`,
    )
  }
}

/** 两张同尺寸 RGBA（pngjs 的 data 布局）之间的落点相似度。 */
export function landingSimilarity(referenceData, freshData, width, height) {
  const output = new Uint8Array(width * height * 4)
  const changed = pixelmatch(referenceData, freshData, output, width, height, {
    threshold: LANDING_PIXELMATCH_THRESHOLD,
    diffMask: true,
  })
  return { similarity: 1 - changed / (width * height), changed, total: width * height }
}

/**
 * 用刚截到的 bbox 局部图校验落点，不通过就抛错。
 * freshData 必须是 bbox 尺寸的 RGBA（screen.capture(bbox).toBuffer() 的产物）。
 * 校验做不成的情况一律拒绝点击，各给确定原因：bbox 出界、索引缺 localPath、
 * 参照图已被清理、参照图尺寸与 bbox 不符。
 */
export function assertLandingMatches({
  where, localPath, bbox, freshData, screen, minSimilarity = LANDING_MIN_SIMILARITY,
}) {
  assertBboxOnScreen(bbox, screen, where)
  // 长度不符时 pixelmatch 会静默读到 undefined 并给出荒谬的相似度，必须先把住。
  if (freshData.length !== bbox.width * bbox.height * 4) {
    throw new Error(
      `${where}: 新截的局部图是 ${freshData.length} 字节，与 bbox 要求的 ` +
      `${bbox.width * bbox.height * 4} 字节不符，无法比对。${LANDING_RELOCATE}`,
    )
  }
  if (typeof localPath !== 'string' || localPath === '') {
    throw new Error(`${where}: 索引条目缺 localPath，没有可比对的参照图。${LANDING_RELOCATE}`)
  }
  if (!existsSync(localPath)) {
    throw new Error(
      `${where}: 原始裁剪图已不存在（可能已被 vp_summarize 或过期清理删掉），无法校验落点。${LANDING_RELOCATE}`,
    )
  }
  const reference = PNG.sync.read(readFileSync(localPath))
  if (reference.width !== bbox.width || reference.height !== bbox.height) {
    throw new Error(
      `${where}: 参照图尺寸 ${reference.width}x${reference.height} 与 bbox ` +
      `${bbox.width}x${bbox.height} 不符，索引已不可信。${LANDING_RELOCATE}`,
    )
  }

  const { similarity, changed, total } = landingSimilarity(reference.data, freshData, bbox.width, bbox.height)
  if (similarity < minSimilarity) {
    throw new Error(
      `${where}: 落点校验未通过，当前画面与该区域原图只有 ${(similarity * 100).toFixed(2)}% 相同` +
      `（差异 ${changed}/${total} 像素，要求 >= ${(minSimilarity * 100).toFixed(0)}%），点击已取消。` +
      LANDING_REFUSE_HINT,
    )
  }
  return { similarity, changed, total }
}
