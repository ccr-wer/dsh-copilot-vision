// 跨平台虚拟输入投递：不移动真实光标，把鼠标事件送给坐标下的目标。
//
// 平台实现：
//   - Windows：常驻 powershell.exe 助手，WindowFromPoint → ScreenToClient →
//     PostMessage(WM_MOUSEMOVE / WM_*BUTTONDOWN/UP / WM_MOUSEWHEEL ...)。
//   - macOS：按需用 clang 编译一个极小的 C 助手（缓存在 tmpdir），
//     CGWindowListCopyWindowInfo 找坐标下的窗口属主 pid → CGEventCreateMouseEvent →
//     CGEventPostToPid(pid, event)。事件只发给目标进程，不移动系统光标。
//     坐标为逻辑点（physical / scaleFactor），需要「辅助功能」权限（AXIsProcessTrusted）。
//   - 其他平台：直接报"不支持"，不会静默退回移动真实鼠标。
//
// 公共函数（virtualHover / virtualClick / virtualDrag / virtualScroll）接收插件统一的
// 物理像素坐标，并附带 scaleFactor；Windows 直接用物理坐标（进程已 DPI 感知），
// macOS 除以 scaleFactor 换算成逻辑点后交给 CGEvent。

import { execFile, spawn } from 'node:child_process'
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

/**
 * Linux 虚拟鼠标仅支持 X11 会话（XSendEvent 定向投递）。
 * - Wayland 会话（XDG_SESSION_TYPE=wayland）没有全局定向鼠标事件投递，返回 false；
 * - 没有 DISPLAY（纯 Wayland / 无图形会话）返回 false；
 * - X11（含未设置 XDG_SESSION_TYPE 的 Xorg 会话）返回 true。
 */
export function isLinuxX11Session(env = process.env) {
  if (typeof env?.DISPLAY !== 'string' || env.DISPLAY.trim() === '') return false
  if (env.XDG_SESSION_TYPE === 'wayland') return false
  return true
}

/** 当前平台/会话是否支持虚拟输入投递（Windows、macOS 或 Linux/X11）。 */
export function isVirtualInputSupported(env = process.env) {
  if (process.platform === 'win32' || process.platform === 'darwin') return true
  if (process.platform === 'linux') return isLinuxX11Session(env)
  return false
}

export const VIRTUAL_INPUT_SUPPORTED_PLATFORM = isVirtualInputSupported()

const UNSUPPORTED_HINT = '虚拟鼠标的系统事件投递支持 Windows、macOS 与 Linux/X11'

// ============================================================================
// 公共：物理像素 → macOS 逻辑点 + 助手命令行参数构造（纯函数，可跨平台测试）
// ============================================================================

const round2 = (value) => Math.round(value * 100) / 100

/** 物理像素坐标 → macOS 逻辑点（global display 坐标，点）。scaleFactor 来自主屏。 */
export function toMacLogical(point, scaleFactor) {
  if (!Number.isFinite(scaleFactor) || scaleFactor <= 0) {
    throw new Error(`toMacLogical: scaleFactor 必须是正数，收到 ${scaleFactor}`)
  }
  if (!Number.isFinite(point?.x) || !Number.isFinite(point?.y)) {
    throw new Error(`toMacLogical: 坐标必须是有限数字，收到 ${JSON.stringify(point)}`)
  }
  return {
    x: round2(point.x / scaleFactor),
    y: round2(point.y / scaleFactor),
  }
}

/**
 * 构造 macOS C 助手的命令行参数（全部为字符串）。
 * 统一把物理像素除以 scaleFactor 换算成逻辑点。
 */
export function buildMacArgs(command, params = {}) {
  const scaleFactor = params.scaleFactor ?? 1
  const fmt = (value) => String(value)
  const point = (x, y) => {
    const logical = toMacLogical({ x, y }, scaleFactor)
    return [fmt(logical.x), fmt(logical.y)]
  }
  switch (command) {
    case 'move':
      return ['move', ...point(params.x, params.y)]
    case 'click':
      return [
        'click', ...point(params.x, params.y),
        fmt(params.button ?? 0), fmt(params.count ?? 1),
      ]
    case 'drag': {
      const from = point(params.fromX, params.fromY)
      const to = point(params.toX, params.toY)
      return ['drag', ...from, ...to, fmt(params.button ?? 0), fmt(params.durationMs ?? 200)]
    }
    case 'scroll':
      return [
        'scroll', ...point(params.x, params.y),
        fmt(params.vertical ?? 0), fmt(params.horizontal ?? 0), fmt(params.unit ?? 0),
      ]
    default:
      throw new Error(`buildMacArgs: 未知命令 ${command}`)
  }
}

// ============================================================================
// Windows：常驻 PowerShell 助手
// ============================================================================

const HELPER_SCRIPT_PATH = join(tmpdir(), 'vision-pilot-virtual-input.ps1')
const DEFAULT_TIMEOUT_MS = 8000
// 拖动时长由调用方传入（上限 5000ms），助手侧按 16ms 一步节流，请求超时要覆盖这段耗时。
const DRAG_TIMEOUT_BASE_MS = 4000

const HELPER_SCRIPT = String.raw`$ErrorActionPreference = 'Stop'
Add-Type @'
using System;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

public static class VpVirtualInput {
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X; public int Y; }

  [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr value);
  [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(POINT p);
  [DllImport("user32.dll")] static extern bool ScreenToClient(IntPtr h, ref POINT p);
  [DllImport("user32.dll")] static extern bool PostMessage(IntPtr h, uint msg, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr h, uint flags);
  [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);

  const uint WM_MOUSEMOVE = 0x0200;
  const uint WM_LBUTTONDOWN = 0x0201, WM_LBUTTONUP = 0x0202, WM_LBUTTONDBLCLK = 0x0203;
  const uint WM_RBUTTONDOWN = 0x0204, WM_RBUTTONUP = 0x0205, WM_RBUTTONDBLCLK = 0x0206;
  const uint WM_MBUTTONDOWN = 0x0207, WM_MBUTTONUP = 0x0208, WM_MBUTTONDBLCLK = 0x0209;
  const uint WM_MOUSEWHEEL = 0x020A, WM_MOUSEHWHEEL = 0x020E;
  const int MK_LBUTTON = 0x0001, MK_RBUTTON = 0x0002, MK_MBUTTON = 0x0010;

  public static void Init() {
    try { SetProcessDpiAwarenessContext(new IntPtr(-4)); }
    catch { try { SetProcessDPIAware(); } catch { } }
  }

  static IntPtr MakeLParam(int x, int y) {
    int v = ((y & 0xFFFF) << 16) | (x & 0xFFFF);
    return new IntPtr(v);
  }

  static void Messages(int button, out uint down, out uint up, out uint dbl, out int mk) {
    if (button == 1) { down = WM_RBUTTONDOWN; up = WM_RBUTTONUP; dbl = WM_RBUTTONDBLCLK; mk = MK_RBUTTON; }
    else if (button == 2) { down = WM_MBUTTONDOWN; up = WM_MBUTTONUP; dbl = WM_MBUTTONDBLCLK; mk = MK_MBUTTON; }
    else { down = WM_LBUTTONDOWN; up = WM_LBUTTONUP; dbl = WM_LBUTTONDBLCLK; mk = MK_LBUTTON; }
  }

  public static IntPtr TargetAt(int x, int y) {
    POINT pt = new POINT(); pt.X = x; pt.Y = y;
    return WindowFromPoint(pt);
  }

  static IntPtr MakeClientPoint(IntPtr h, int x, int y) {
    POINT c = new POINT(); c.X = x; c.Y = y;
    ScreenToClient(h, ref c);
    return MakeLParam(c.X, c.Y);
  }

  static void Activate(IntPtr h) {
    IntPtr root = GetAncestor(h, 2);
    if (root == IntPtr.Zero) root = h;
    if (GetForegroundWindow() != root) {
      try { SetForegroundWindow(root); } catch { }
    }
  }

  public static void MoveAt(int x, int y) {
    IntPtr h = TargetAt(x, y);
    if (h == IntPtr.Zero) return;
    PostMessage(h, WM_MOUSEMOVE, IntPtr.Zero, MakeClientPoint(h, x, y));
  }

  public static void ClickAt(int x, int y, int button, int count, int activate) {
    IntPtr h = TargetAt(x, y);
    if (h == IntPtr.Zero) return;
    if (activate != 0) Activate(h);
    uint down, up, dbl; int mk;
    Messages(button, out down, out up, out dbl, out mk);
    IntPtr lp = MakeClientPoint(h, x, y);
    PostMessage(h, WM_MOUSEMOVE, IntPtr.Zero, lp);
    PostMessage(h, down, new IntPtr(mk), lp);
    PostMessage(h, up, IntPtr.Zero, lp);
    if (count >= 2) {
      Thread.Sleep(60);
      PostMessage(h, dbl, new IntPtr(mk), lp);
      PostMessage(h, up, IntPtr.Zero, lp);
    }
  }

  public static void DragFromTo(int fromX, int fromY, int toX, int toY, int button, int durationMs) {
    IntPtr h = TargetAt(fromX, fromY);
    if (h == IntPtr.Zero) return;
    Activate(h);
    uint down, up, dbl; int mk;
    Messages(button, out down, out up, out dbl, out mk);
    PostMessage(h, WM_MOUSEMOVE, IntPtr.Zero, MakeClientPoint(h, fromX, fromY));
    PostMessage(h, down, new IntPtr(mk), MakeClientPoint(h, fromX, fromY));
    int steps = Math.Max(1, Math.Min(60, durationMs / 16));
    int stepDelay = steps > 1 ? Math.Max(1, durationMs / steps) : 0;
    try {
      for (int i = 1; i <= steps; i++) {
        double t = (double)i / steps;
        int sx = (int)Math.Round(fromX + (toX - fromX) * t);
        int sy = (int)Math.Round(fromY + (toY - fromY) * t);
        PostMessage(h, WM_MOUSEMOVE, new IntPtr(mk), MakeClientPoint(h, sx, sy));
        if (stepDelay > 0 && i < steps) Thread.Sleep(stepDelay);
      }
    } finally {
      PostMessage(h, up, IntPtr.Zero, MakeClientPoint(h, toX, toY));
    }
  }

  public static void WheelAt(int x, int y, int vertical, int horizontal, int unit) {
    IntPtr h = TargetAt(x, y);
    if (h == IntPtr.Zero) return;
    PostMessage(h, WM_MOUSEMOVE, IntPtr.Zero, MakeClientPoint(h, x, y));
    IntPtr screenLp = MakeLParam(x, y);
    if (vertical != 0) {
      int delta = unit == 0 ? vertical * 120 : vertical;
      int w = unchecked((int)((uint)(delta & 0xFFFF) << 16));
      PostMessage(h, WM_MOUSEWHEEL, new IntPtr(w), screenLp);
    }
    if (horizontal != 0) {
      int delta = unit == 0 ? horizontal * 120 : horizontal;
      int w = unchecked((int)((uint)(delta & 0xFFFF) << 16));
      PostMessage(h, WM_MOUSEHWHEEL, new IntPtr(w), screenLp);
    }
  }

  public static long RootOf(long handle) {
    IntPtr h = GetAncestor(new IntPtr(handle), 2);
    return (h == IntPtr.Zero ? new IntPtr(handle) : h).ToInt64();
  }

  public static string ClassOf(long handle) {
    IntPtr h = new IntPtr(handle);
    StringBuilder sb = new StringBuilder(256);
    GetClassName(h, sb, 256);
    return sb.ToString();
  }

  public static string TitleOf(long handle) {
    IntPtr h = new IntPtr(handle);
    StringBuilder sb = new StringBuilder(512);
    GetWindowText(h, sb, 512);
    return sb.ToString();
  }
}
'@
[VpVirtualInput]::Init()

function Reply($obj) {
  [Console]::Out.WriteLine(($obj | ConvertTo-Json -Compress -Depth 4))
  [Console]::Out.Flush()
}

while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  if ($line.Trim() -eq '') { continue }
  if ($line.Trim() -eq '{"cmd":"quit"}') { break }
  $req = $null
  try {
    $req = $line | ConvertFrom-Json
    $id = $req.id
    switch ($req.cmd) {
      'ping' { Reply @{ id = $id; ok = $true; pid = $PID } }
      'move' {
        $h = [VpVirtualInput]::TargetAt([int]$req.x, [int]$req.y)
        [VpVirtualInput]::MoveAt([int]$req.x, [int]$req.y)
        $root = [VpVirtualInput]::RootOf($h.ToInt64())
        Reply @{ id = $id; ok = $true; hwnd = $root; class = [VpVirtualInput]::ClassOf($root); title = [VpVirtualInput]::TitleOf($root) }
      }
      'click' {
        $h = [VpVirtualInput]::TargetAt([int]$req.x, [int]$req.y)
        [VpVirtualInput]::ClickAt([int]$req.x, [int]$req.y, [int]$req.button, [int]$req.count, [int]$req.activate)
        $root = [VpVirtualInput]::RootOf($h.ToInt64())
        Reply @{ id = $id; ok = $true; hwnd = $root; class = [VpVirtualInput]::ClassOf($root); title = [VpVirtualInput]::TitleOf($root) }
      }
      'drag' {
        [VpVirtualInput]::DragFromTo([int]$req.fromX, [int]$req.fromY, [int]$req.toX, [int]$req.toY, [int]$req.button, [int]$req.durationMs)
        Reply @{ id = $id; ok = $true }
      }
      'scroll' {
        [VpVirtualInput]::WheelAt([int]$req.x, [int]$req.y, [int]$req.vertical, [int]$req.horizontal, [int]$req.unit)
        Reply @{ id = $id; ok = $true }
      }
      default { Reply @{ id = $id; ok = $false; error = 'unknown cmd' } }
    }
  } catch {
    Reply @{ id = $(if ($null -ne $req) { $req.id } else { 0 }); ok = $false; error = $_.Exception.Message }
  }
}
`

let helper = null
let readyPromise = null
let exitHookInstalled = false

function refHelper(s) {
  try { s.child.ref?.() } catch {}
  for (const stream of [s.child.stdin, s.child.stdout, s.child.stderr]) {
    try { stream?.ref?.() } catch {}
  }
}

function unrefHelper(s) {
  try { s.child.unref?.() } catch {}
  for (const stream of [s.child.stdin, s.child.stdout, s.child.stderr]) {
    try { stream?.unref?.() } catch {}
  }
}

function failAll(s, error) {
  for (const [, pending] of s.pending) {
    clearTimeout(pending.timer)
    pending.reject(error)
  }
  s.pending.clear()
}

function onLine(s, line) {
  let message
  try {
    message = JSON.parse(line)
  } catch {
    return
  }
  const pending = s.pending.get(message.id)
  if (pending === undefined) return
  s.pending.delete(message.id)
  clearTimeout(pending.timer)
  if (s.pending.size === 0) unrefHelper(s)
  if (message.ok === true) pending.resolve(message)
  else pending.reject(new Error(message.error ?? '虚拟输入助手返回失败'))
}

function ensureWinHelper() {
  if (process.platform !== 'win32') {
    throw new Error(`${UNSUPPORTED_HINT}（当前平台 ${process.platform}）；不会退回移动真实鼠标`)
  }
  if (helper !== null && !helper.exited) return helper

  writeFileSync(HELPER_SCRIPT_PATH, HELPER_SCRIPT, 'utf8')
  const child = spawn(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', HELPER_SCRIPT_PATH],
    { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true },
  )
  const s = {
    child,
    pending: new Map(),
    seq: 0,
    buf: '',
    stderrTail: '',
    exited: false,
  }
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk) => {
    s.buf += chunk
    let index
    while ((index = s.buf.indexOf('\n')) >= 0) {
      const line = s.buf.slice(0, index).trim()
      s.buf = s.buf.slice(index + 1)
      if (line !== '') onLine(s, line)
    }
  })
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (chunk) => {
    s.stderrTail = (s.stderrTail + chunk).slice(-2000)
  })
  child.on('error', (error) => {
    s.exited = true
    readyPromise = null
    failAll(s, error)
  })
  child.on('exit', (code) => {
    s.exited = true
    readyPromise = null
    if (helper === s) helper = null
    const tail = s.stderrTail.trim()
    failAll(s, new Error(`虚拟鼠标输入助手已退出（code=${code}）${tail === '' ? '' : `：${tail}`}`))
  })
  child.stdin.on('error', () => {})

  helper = s
  if (!exitHookInstalled) {
    exitHookInstalled = true
    process.once('exit', () => {
      try { helper?.child?.kill() } catch {}
    })
  }
  return s
}

function sendWinRequest(s, payload, timeoutMs) {
  return new Promise((resolve, reject) => {
    const id = ++s.seq
    const timer = setTimeout(() => {
      if (s.pending.has(id)) {
        s.pending.delete(id)
        if (s.pending.size === 0) unrefHelper(s)
        reject(new Error(`虚拟鼠标输入助手响应超时（${timeoutMs}ms）`))
      }
    }, timeoutMs)
    timer.unref?.()
    s.pending.set(id, { resolve, reject, timer })
    refHelper(s)
    try {
      s.child.stdin.write(`${JSON.stringify({ id, ...payload })}\n`)
    } catch (error) {
      clearTimeout(timer)
      s.pending.delete(id)
      reject(error)
    }
  })
}

async function ensureWinReady() {
  const s = ensureWinHelper()
  if (readyPromise === null) {
    readyPromise = sendWinRequest(s, { cmd: 'ping' }, 12000)
      .then(() => s)
      .catch((error) => {
        readyPromise = null
        throw new Error(`虚拟鼠标输入助手启动失败：${error instanceof Error ? error.message : String(error)}`)
      })
  }
  await readyPromise
  return s
}

async function winCall(payload, timeoutMs = DEFAULT_TIMEOUT_MS) {
  const s = await ensureWinReady()
  return await sendWinRequest(s, payload, timeoutMs)
}

// ============================================================================
// macOS：clang 编译的 C 助手 + CGEventPostToPid（只发给目标进程）
// ============================================================================

const MAC_HELPER_VERSION = 'v1'
const MAC_SOURCE_PATH = join(tmpdir(), `vision-pilot-virtual-input-mac-${MAC_HELPER_VERSION}.c`)
const MAC_BINARY_PATH = join(tmpdir(), `vision-pilot-virtual-input-mac-${MAC_HELPER_VERSION}`)

const MAC_TRUST_HINT =
  'macOS 未授予辅助功能权限：请在「系统设置 → 隐私与安全性 → 辅助功能」中勾选宿主应用（如 Terminal / DSH），' +
  '授权后重启宿主进程再试。虚拟鼠标只向目标进程投递事件，不会移动真实指针'

const MAC_HELPER_SOURCE = String.raw`
#include <ApplicationServices/ApplicationServices.h>
#include <CoreGraphics/CoreGraphics.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

static void fail(const char *message) {
  fprintf(stderr, "%s\n", message);
  exit(2);
}

typedef struct {
  CGEventType down;
  CGEventType up;
  CGEventType dragged;
  CGMouseButton button;
} ButtonMap;

static ButtonMap button_map(int button) {
  if (button == 1) {
    ButtonMap m = { kCGEventRightMouseDown, kCGEventRightMouseUp, kCGEventRightMouseDragged, kCGMouseButtonRight };
    return m;
  }
  if (button == 2) {
    ButtonMap m = { kCGEventOtherMouseDown, kCGEventOtherMouseUp, kCGEventOtherMouseDragged, kCGMouseButtonCenter };
    return m;
  }
  ButtonMap m = { kCGEventLeftMouseDown, kCGEventLeftMouseUp, kCGEventLeftMouseDragged, kCGMouseButtonLeft };
  return m;
}

static int find_pid_at(double x, double y, char *owner, size_t owner_len) {
  CFArrayRef windows = CGWindowListCopyWindowInfo(
      kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements,
      kCGNullWindowID);
  if (windows == NULL) return -1;
  int fallback = -1;
  char fallback_owner[256];
  fallback_owner[0] = '\0';
  long count = CFArrayGetCount(windows);
  for (long i = 0; i < count; i++) {
    CFDictionaryRef window = (CFDictionaryRef)CFArrayGetValueAtIndex(windows, i);
    if (window == NULL) continue;
    CFDictionaryRef bounds = (CFDictionaryRef)CFDictionaryGetValue(window, kCGWindowBounds);
    CGRect rect;
    if (bounds == NULL || !CGRectMakeWithDictionaryRepresentation(bounds, &rect)) continue;
    if (x < rect.origin.x || y < rect.origin.y ||
        x >= rect.origin.x + rect.size.width || y >= rect.origin.y + rect.size.height) continue;
    int layer = 0;
    CFNumberRef layer_num = (CFNumberRef)CFDictionaryGetValue(window, kCGWindowLayer);
    if (layer_num != NULL) CFNumberGetValue(layer_num, kCFNumberIntType, &layer);
    int pid = -1;
    CFNumberRef pid_num = (CFNumberRef)CFDictionaryGetValue(window, kCGWindowOwnerPID);
    if (pid_num == NULL || !CFNumberGetValue(pid_num, kCFNumberIntType, &pid)) continue;
    CFStringRef name = (CFStringRef)CFDictionaryGetValue(window, kCGWindowOwnerName);
    char name_buf[256];
    name_buf[0] = '\0';
    if (name != NULL) {
      CFStringGetCString(name, name_buf, sizeof(name_buf), kCFStringEncodingUTF8);
    }
    if (layer == 0) {
      if (owner != NULL && owner_len > 0) {
        strncpy(owner, name_buf, owner_len - 1);
        owner[owner_len - 1] = '\0';
      }
      CFRelease(windows);
      return pid;
    }
    if (fallback == -1) {
      fallback = pid;
      strncpy(fallback_owner, name_buf, sizeof(fallback_owner) - 1);
      fallback_owner[sizeof(fallback_owner) - 1] = '\0';
    }
  }
  CFRelease(windows);
  if (fallback != -1 && owner != NULL && owner_len > 0) {
    strncpy(owner, fallback_owner, owner_len - 1);
    owner[owner_len - 1] = '\0';
  }
  return fallback;
}

static void post_to(pid_t pid, CGEventRef event) {
  if (event == NULL) fail("CGEventCreate returned NULL");
  CGEventPostToPid(pid, event);
  CFRelease(event);
}

static int parse_int(const char *value, const char *label) {
  char *end = NULL;
  long parsed = strtol(value, &end, 10);
  if (end == value || (end != NULL && *end != '\0')) {
    fprintf(stderr, "bad integer for %s: %s\n", label, value);
    exit(2);
  }
  return (int)parsed;
}

static double parse_double(const char *value, const char *label) {
  char *end = NULL;
  double parsed = strtod(value, &end);
  if (end == value || (end != NULL && *end != '\0')) {
    fprintf(stderr, "bad number for %s: %s\n", label, value);
    exit(2);
  }
  return parsed;
}

int main(int argc, char **argv) {
  if (argc < 2) fail("missing command");
  if (!AXIsProcessTrusted()) fail("not-trusted");
  const char *cmd = argv[1];
  char owner[256];
  owner[0] = '\0';

  if (strcmp(cmd, "ping") == 0) {
    printf("OK trusted=1\n");
    return 0;
  }
  if (strcmp(cmd, "move") == 0) {
    if (argc < 4) fail("move needs x y");
    double x = parse_double(argv[2], "x");
    double y = parse_double(argv[3], "y");
    int pid = find_pid_at(x, y, owner, sizeof(owner));
    if (pid <= 0) fail("no-window");
    CGEventRef move = CGEventCreateMouseEvent(NULL, kCGEventMouseMoved, CGPointMake(x, y), kCGMouseButtonLeft);
    post_to(pid, move);
    printf("OK pid=%d owner=%s\n", pid, owner);
    return 0;
  }
  if (strcmp(cmd, "click") == 0) {
    if (argc < 6) fail("click needs x y button count");
    double x = parse_double(argv[2], "x");
    double y = parse_double(argv[3], "y");
    int button = parse_int(argv[4], "button");
    int count = parse_int(argv[5], "count");
    int pid = find_pid_at(x, y, owner, sizeof(owner));
    if (pid <= 0) fail("no-window");
    ButtonMap map = button_map(button);
    CGEventRef move = CGEventCreateMouseEvent(NULL, kCGEventMouseMoved, CGPointMake(x, y), kCGMouseButtonLeft);
    post_to(pid, move);
    CGEventRef down = CGEventCreateMouseEvent(NULL, map.down, CGPointMake(x, y), map.button);
    if (down == NULL) fail("CGEventCreateMouseEvent down failed");
    CGEventSetIntegerValueField(down, kCGMouseEventClickState, 1);
    post_to(pid, down);
    CGEventRef up = CGEventCreateMouseEvent(NULL, map.up, CGPointMake(x, y), map.button);
    if (up == NULL) fail("CGEventCreateMouseEvent up failed");
    CGEventSetIntegerValueField(up, kCGMouseEventClickState, 1);
    post_to(pid, up);
    if (count >= 2) {
      usleep(60000);
      CGEventRef down2 = CGEventCreateMouseEvent(NULL, map.down, CGPointMake(x, y), map.button);
      if (down2 == NULL) fail("CGEventCreateMouseEvent down2 failed");
      CGEventSetIntegerValueField(down2, kCGMouseEventClickState, 2);
      post_to(pid, down2);
      CGEventRef up2 = CGEventCreateMouseEvent(NULL, map.up, CGPointMake(x, y), map.button);
      if (up2 == NULL) fail("CGEventCreateMouseEvent up2 failed");
      CGEventSetIntegerValueField(up2, kCGMouseEventClickState, 2);
      post_to(pid, up2);
    }
    printf("OK pid=%d owner=%s\n", pid, owner);
    return 0;
  }
  if (strcmp(cmd, "drag") == 0) {
    if (argc < 8) fail("drag needs fromX fromY toX toY button durationMs");
    double from_x = parse_double(argv[2], "fromX");
    double from_y = parse_double(argv[3], "fromY");
    double to_x = parse_double(argv[4], "toX");
    double to_y = parse_double(argv[5], "toY");
    int button = parse_int(argv[6], "button");
    int duration_ms = parse_int(argv[7], "durationMs");
    int pid = find_pid_at(from_x, from_y, owner, sizeof(owner));
    if (pid <= 0) fail("no-window");
    ButtonMap map = button_map(button);
    CGEventRef move = CGEventCreateMouseEvent(NULL, kCGEventMouseMoved, CGPointMake(from_x, from_y), kCGMouseButtonLeft);
    post_to(pid, move);
    CGEventRef down = CGEventCreateMouseEvent(NULL, map.down, CGPointMake(from_x, from_y), map.button);
    if (down == NULL) fail("CGEventCreateMouseEvent down failed");
    CGEventSetIntegerValueField(down, kCGMouseEventClickState, 1);
    post_to(pid, down);
    int steps = duration_ms / 16;
    if (steps < 1) steps = 1;
    if (steps > 60) steps = 60;
    int step_delay_us = steps > 1 ? (duration_ms * 1000) / steps : 0;
    for (int i = 1; i <= steps; i++) {
      double t = (double)i / (double)steps;
      double sx = from_x + (to_x - from_x) * t;
      double sy = from_y + (to_y - from_y) * t;
      CGEventRef dragged = CGEventCreateMouseEvent(NULL, map.dragged, CGPointMake(sx, sy), map.button);
      if (dragged != NULL) post_to(pid, dragged);
      if (step_delay_us > 0 && i < steps) usleep((useconds_t)step_delay_us);
    }
    CGEventRef up = CGEventCreateMouseEvent(NULL, map.up, CGPointMake(to_x, to_y), map.button);
    if (up == NULL) fail("CGEventCreateMouseEvent up failed");
    CGEventSetIntegerValueField(up, kCGMouseEventClickState, 1);
    post_to(pid, up);
    printf("OK pid=%d owner=%s\n", pid, owner);
    return 0;
  }
  if (strcmp(cmd, "scroll") == 0) {
    if (argc < 7) fail("scroll needs x y vertical horizontal unit");
    double x = parse_double(argv[2], "x");
    double y = parse_double(argv[3], "y");
    int vertical = parse_int(argv[4], "vertical");
    int horizontal = parse_int(argv[5], "horizontal");
    int unit = parse_int(argv[6], "unit");
    int pid = find_pid_at(x, y, owner, sizeof(owner));
    if (pid <= 0) fail("no-window");
    CGEventRef move = CGEventCreateMouseEvent(NULL, kCGEventMouseMoved, CGPointMake(x, y), kCGMouseButtonLeft);
    post_to(pid, move);
    CGScrollEventUnit scroll_unit = unit == 0 ? kCGScrollEventUnitLine : kCGScrollEventUnitPixel;
    CGEventRef event = CGEventCreateScrollWheelEvent(NULL, scroll_unit, 2, vertical, horizontal);
    if (event == NULL) fail("CGEventCreateScrollWheelEvent failed");
    CGEventPostToPid(pid, event);
    CFRelease(event);
    printf("OK pid=%d owner=%s\n", pid, owner);
    return 0;
  }
  fail("unknown command");
  return 2;
}
`

let macBuildPromise = null

function needsMacBuild() {
  if (!existsSync(MAC_BINARY_PATH)) return true
  if (!existsSync(MAC_SOURCE_PATH)) return false
  try {
    return statSync(MAC_BINARY_PATH).mtimeMs < statSync(MAC_SOURCE_PATH).mtimeMs
  } catch {
    return true
  }
}

async function ensureMacBinary() {
  if (process.platform !== 'darwin') {
    throw new Error(`${UNSUPPORTED_HINT}（当前平台 ${process.platform}）；不会退回移动真实鼠标`)
  }
  if (macBuildPromise !== null) return await macBuildPromise
  macBuildPromise = (async () => {
    if (needsMacBuild()) {
      writeFileSync(MAC_SOURCE_PATH, MAC_HELPER_SOURCE, 'utf8')
      try {
        await execFileAsync(
          'clang',
          [
            '-O2',
            '-framework', 'ApplicationServices',
            '-framework', 'CoreGraphics',
            '-o', MAC_BINARY_PATH,
            MAC_SOURCE_PATH,
          ],
          { timeout: 60000 },
        )
      } catch (error) {
        if (error?.code === 'ENOENT') {
          throw new Error(
            'macOS 虚拟鼠标需要 Xcode Command Line Tools（找不到 clang）：请先运行 xcode-select --install，装好后重试',
          )
        }
        const stderr = typeof error?.stderr === 'string' ? error.stderr.trim() : ''
        throw new Error(
          `macOS 虚拟鼠标助手编译失败${stderr === '' ? '' : `：${stderr}`}` +
          '（若 clang 提示缺少命令行工具，请运行 xcode-select --install）',
        )
      }
    }
    return MAC_BINARY_PATH
  })()
  try {
    return await macBuildPromise
  } catch (error) {
    macBuildPromise = null
    throw error
  }
}

/** 解析 mac 助手 stdout：`OK pid=123 owner=App Name` → { ok, pid, owner, class, title } */
export function parseMacResponse(stdout) {
  const line = String(stdout ?? '').split('\n').map((s) => s.trim()).find((s) => s !== '')
  if (line === undefined || !line.startsWith('OK')) {
    throw new Error('macOS 虚拟输入助手返回了无法解析的结果')
  }
  const pidMatch = /pid=(-?\d+)/.exec(line)
  const owner = /owner=(.*)$/.exec(line)?.[1]?.trim() ?? ''
  return {
    ok: true,
    ...(pidMatch ? { hwnd: Number(pidMatch[1]) } : {}),
    class: 'macOS',
    title: owner,
  }
}

async function macCall(args, timeoutMs) {
  const binary = await ensureMacBinary()
  let stdout = ''
  try {
    const result = await execFileAsync(binary, args, { timeout: timeoutMs })
    stdout = typeof result.stdout === 'string' ? result.stdout : result.stdout.toString('utf8')
  } catch (error) {
    const stderr = error?.stderr === undefined
      ? ''
      : (typeof error.stderr === 'string' ? error.stderr : error.stderr.toString('utf8')).trim()
    if (/not-trusted/i.test(stderr)) throw new Error(MAC_TRUST_HINT)
    if (/no-window/i.test(stderr)) {
      throw new Error('虚拟鼠标目标坐标下没有找到可见窗口（macOS 只投递给屏幕上存在的窗口）')
    }
    if (error?.killed === true || error?.code === 'ETIMEDOUT') {
      throw new Error(`macOS 虚拟输入助手执行超时（${timeoutMs}ms）`)
    }
    throw new Error(stderr === '' ? (error instanceof Error ? error.message : String(error)) : stderr)
  }
  return parseMacResponse(stdout)
}

function callMac(command, params, timeoutMs) {
  return macCall(buildMacArgs(command, params), timeoutMs)
}

// ============================================================================
// Linux/X11：C 助手 + XSendEvent 定向投递（不移动真实指针）
// ============================================================================

const LINUX_MOUSE_VERSION = 'v1'
const LINUX_MOUSE_SOURCE_PATH = join(tmpdir(), `vision-pilot-virtual-input-linux-${LINUX_MOUSE_VERSION}.c`)
const LINUX_MOUSE_BINARY_PATH = join(tmpdir(), `vision-pilot-virtual-input-linux-${LINUX_MOUSE_VERSION}`)

const LINUX_MOUSE_HINT =
  'Linux 虚拟鼠标需要 C 编译器（cc/gcc/clang）与 libX11 开发头文件：' +
  'Debian/Ubuntu 可执行 sudo apt install build-essential libx11-dev'

const LINUX_UNSUPPORTED_HINT =
  'Linux 虚拟鼠标目前仅支持 X11 会话（XSendEvent 定向投递，不移动真实鼠标指针）；' +
  'Wayland 或无 DISPLAY 时不可用，不会退回移动真实鼠标'

/** 构造 Linux X11 助手的命令行参数（坐标为物理像素，直接传）。 */
export function buildLinuxMouseArgs(command, params = {}) {
  const p = (value) => String(Math.round(value))
  switch (command) {
    case 'move':
      return ['mouse', 'move', p(params.x), p(params.y)]
    case 'click':
      return [
        'mouse', 'click', p(params.x), p(params.y),
        String(params.button ?? 0), String(params.count ?? 1),
      ]
    case 'drag':
      return [
        'mouse', 'drag', p(params.fromX), p(params.fromY), p(params.toX), p(params.toY),
        String(params.button ?? 0), String(params.durationMs ?? 200),
      ]
    case 'scroll':
      return [
        'mouse', 'scroll', p(params.x), p(params.y),
        String(params.vertical ?? 0), String(params.horizontal ?? 0), String(params.unit ?? 0),
      ]
    default:
      throw new Error(`buildLinuxMouseArgs: 未知命令 ${command}`)
  }
}

/** 解析 Linux 助手 stdout：`OK window=0x1234 name=标题`。 */
export function parseLinuxMouseResponse(stdout) {
  const line = String(stdout ?? '').split('\n').map((s) => s.trim()).filter((s) => s !== '').pop()
  if (line === undefined || !line.startsWith('OK')) {
    throw new Error('Linux 虚拟鼠标助手返回了无法解析的结果')
  }
  const winMatch = /window=(0x[0-9a-fA-F]+|\d+)/.exec(line)
  const name = /name=(.*)$/.exec(line)?.[1]?.trim() ?? ''
  return {
    ok: true,
    ...(winMatch ? { hwnd: Number.parseInt(winMatch[1], winMatch[1].startsWith('0x') ? 16 : 10) } : {}),
    class: 'X11',
    title: name,
  }
}

const LINUX_MOUSE_SOURCE = String.raw`
#include <X11/Xlib.h>
#include <X11/Xutil.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

static Display *dpy = NULL;
static Window root = None;

static int ignore_x_error(Display *display, XErrorEvent *event) {
  (void)display;
  (void)event;
  return 0;
}

static void fail(const char *message) {
  fprintf(stderr, "%s\n", message);
  exit(2);
}

static Window window_at(int x, int y) {
  Window win = root;
  for (int depth = 0; depth < 64; depth++) {
    Window child = None;
    int local_x = 0;
    int local_y = 0;
    if (!XTranslateCoordinates(dpy, root, win, x, y, &local_x, &local_y, &child)) break;
    if (child == None) break;
    win = child;
  }
  return win;
}

static Window toplevel_of(Window win) {
  Window current = win;
  for (int i = 0; i < 64; i++) {
    Window root_return = None;
    Window parent_return = None;
    Window *children = NULL;
    unsigned int count = 0;
    if (!XQueryTree(dpy, current, &root_return, &parent_return, &children, &count)) break;
    if (children != NULL) XFree(children);
    if (parent_return == None || parent_return == root) break;
    current = parent_return;
  }
  return current;
}

static void focus_window(Window target) {
  Window top = toplevel_of(target);
  XSetInputFocus(dpy, top, RevertToParent, CurrentTime);
}

static void send_button(Window target, int type, unsigned int button, unsigned int state, int x, int y) {
  int local_x = 0;
  int local_y = 0;
  Window child = None;
  XTranslateCoordinates(dpy, root, target, x, y, &local_x, &local_y, &child);
  XEvent event;
  memset(&event, 0, sizeof(event));
  event.xbutton.type = type;
  event.xbutton.display = dpy;
  event.xbutton.window = target;
  event.xbutton.root = root;
  event.xbutton.subwindow = None;
  event.xbutton.time = CurrentTime;
  event.xbutton.x = local_x;
  event.xbutton.y = local_y;
  event.xbutton.x_root = x;
  event.xbutton.y_root = y;
  event.xbutton.state = state;
  event.xbutton.button = button;
  event.xbutton.same_screen = True;
  XSendEvent(dpy, target, False, 0, &event);
  XFlush(dpy);
}

static void send_motion(Window target, unsigned int state, int x, int y) {
  int local_x = 0;
  int local_y = 0;
  Window child = None;
  XTranslateCoordinates(dpy, root, target, x, y, &local_x, &local_y, &child);
  XEvent event;
  memset(&event, 0, sizeof(event));
  event.xmotion.type = MotionNotify;
  event.xmotion.display = dpy;
  event.xmotion.window = target;
  event.xmotion.root = root;
  event.xmotion.subwindow = None;
  event.xmotion.time = CurrentTime;
  event.xmotion.x = local_x;
  event.xmotion.y = local_y;
  event.xmotion.x_root = x;
  event.xmotion.y_root = y;
  event.xmotion.state = state;
  event.xmotion.is_hint = NotifyNormal;
  event.xmotion.same_screen = True;
  XSendEvent(dpy, target, False, 0, &event);
  XFlush(dpy);
}

static unsigned int x_button_for(int button_index) {
  if (button_index == 1) return 3;
  if (button_index == 2) return 2;
  return 1;
}

static unsigned int x_mask_for(int button_index) {
  if (button_index == 1) return Button3Mask;
  if (button_index == 2) return Button2Mask;
  return Button1Mask;
}

static void click_at(int x, int y, int button_index, int count) {
  Window target = window_at(x, y);
  focus_window(target);
  unsigned int xbutton = x_button_for(button_index);
  send_motion(target, 0, x, y);
  send_button(target, ButtonPress, xbutton, 0, x, y);
  send_button(target, ButtonRelease, xbutton, 0, x, y);
  if (count >= 2) {
    usleep(60000);
    send_button(target, ButtonPress, xbutton, 0, x, y);
    send_button(target, ButtonRelease, xbutton, 0, x, y);
  }
}

static void drag_from_to(int from_x, int from_y, int to_x, int to_y, int button_index, int duration_ms) {
  Window target = window_at(from_x, from_y);
  focus_window(target);
  unsigned int xbutton = x_button_for(button_index);
  unsigned int mask = x_mask_for(button_index);
  send_motion(target, 0, from_x, from_y);
  send_button(target, ButtonPress, xbutton, 0, from_x, from_y);
  int steps = duration_ms / 16;
  if (steps < 1) steps = 1;
  if (steps > 60) steps = 60;
  int delay_us = steps > 1 ? (duration_ms * 1000) / steps : 0;
  for (int i = 1; i <= steps; i++) {
    double t = (double)i / (double)steps;
    int sx = (int)(from_x + (to_x - from_x) * t + 0.5);
    int sy = (int)(from_y + (to_y - from_y) * t + 0.5);
    send_motion(target, mask, sx, sy);
    if (delay_us > 0 && i < steps) usleep((useconds_t)delay_us);
  }
  send_button(target, ButtonRelease, xbutton, 0, to_x, to_y);
}

static int wheel_steps(int delta, int unit) {
  if (delta == 0) return 0;
  int steps;
  if (unit == 0) steps = abs(delta);
  else steps = (abs(delta) + 119) / 120;
  if (steps < 1) steps = 1;
  if (steps > 50) steps = 50;
  return delta > 0 ? steps : -steps;
}

static void wheel_button(Window target, int button, int steps, int x, int y) {
  int count = abs(steps);
  for (int i = 0; i < count; i++) {
    send_button(target, ButtonPress, (unsigned int)button, 0, x, y);
    send_button(target, ButtonRelease, (unsigned int)button, 0, x, y);
  }
}

static void scroll_at(int x, int y, int vertical, int horizontal, int unit) {
  Window target = window_at(x, y);
  send_motion(target, 0, x, y);
  int vsteps = wheel_steps(vertical, unit);
  int hsteps = wheel_steps(horizontal, unit);
  if (vsteps > 0) wheel_button(target, 4, vsteps, x, y);
  else if (vsteps < 0) wheel_button(target, 5, vsteps, x, y);
  if (hsteps > 0) wheel_button(target, 7, hsteps, x, y);
  else if (hsteps < 0) wheel_button(target, 6, hsteps, x, y);
}

static void print_ok(Window target) {
  Window top = toplevel_of(target);
  char *name = NULL;
  char *chosen = NULL;
  if (XFetchName(dpy, target, &name) && name != NULL && name[0] != '\0') {
    chosen = name;
  } else {
    if (name != NULL) { XFree(name); name = NULL; }
    if (XFetchName(dpy, top, &name) && name != NULL) chosen = name;
  }
  printf("OK window=0x%lx name=", (unsigned long)target);
  if (chosen != NULL) {
    for (const char *p = chosen; *p; p++) {
      char c = *p;
      if (c == '\n' || c == '\r') c = ' ';
      fputc(c, stdout);
    }
  }
  fputc('\n', stdout);
  fflush(stdout);
  if (name != NULL) XFree(name);
}

int main(int argc, char **argv) {
  if (argc < 3) fail("missing command");
  dpy = XOpenDisplay(NULL);
  if (dpy == NULL) fail("no-display");
  XSetErrorHandler(ignore_x_error);
  root = DefaultRootWindow(dpy);
  const char *cmd = argv[2];
  if (strcmp(cmd, "move") == 0) {
    if (argc < 5) fail("move needs x y");
    int x = atoi(argv[3]);
    int y = atoi(argv[4]);
    Window target = window_at(x, y);
    send_motion(target, 0, x, y);
    print_ok(target);
  } else if (strcmp(cmd, "click") == 0) {
    if (argc < 7) fail("click needs x y button count");
    int x = atoi(argv[3]);
    int y = atoi(argv[4]);
    int button = atoi(argv[5]);
    int count = atoi(argv[6]);
    Window target = window_at(x, y);
    click_at(x, y, button, count);
    print_ok(target);
  } else if (strcmp(cmd, "drag") == 0) {
    if (argc < 9) fail("drag needs fromX fromY toX toY button durationMs");
    int from_x = atoi(argv[3]);
    int from_y = atoi(argv[4]);
    int to_x = atoi(argv[5]);
    int to_y = atoi(argv[6]);
    int button = atoi(argv[7]);
    int duration_ms = atoi(argv[8]);
    Window target = window_at(from_x, from_y);
    drag_from_to(from_x, from_y, to_x, to_y, button, duration_ms);
    print_ok(target);
  } else if (strcmp(cmd, "scroll") == 0) {
    if (argc < 8) fail("scroll needs x y vertical horizontal unit");
    int x = atoi(argv[3]);
    int y = atoi(argv[4]);
    int vertical = atoi(argv[5]);
    int horizontal = atoi(argv[6]);
    int unit = atoi(argv[7]);
    Window target = window_at(x, y);
    scroll_at(x, y, vertical, horizontal, unit);
    print_ok(target);
  } else {
    fail("unknown command");
  }
  XCloseDisplay(dpy);
  return 0;
}
`

let linuxBuildPromise = null

function needsLinuxBuild() {
  if (!existsSync(LINUX_MOUSE_BINARY_PATH)) return true
  if (!existsSync(LINUX_MOUSE_SOURCE_PATH)) return false
  try {
    return statSync(LINUX_MOUSE_BINARY_PATH).mtimeMs < statSync(LINUX_MOUSE_SOURCE_PATH).mtimeMs
  } catch {
    return true
  }
}

async function ensureLinuxBinary() {
  if (process.platform !== 'linux') {
    throw new Error(`${UNSUPPORTED_HINT}（当前平台 ${process.platform}）；不会退回移动真实鼠标`)
  }
  if (linuxBuildPromise !== null) return await linuxBuildPromise
  linuxBuildPromise = (async () => {
    let sourceChanged = true
    try {
      sourceChanged = readFileSync(LINUX_MOUSE_SOURCE_PATH, 'utf8') !== LINUX_MOUSE_SOURCE
    } catch {
      sourceChanged = true
    }
    if (sourceChanged) writeFileSync(LINUX_MOUSE_SOURCE_PATH, LINUX_MOUSE_SOURCE, 'utf8')
    if (needsLinuxBuild()) {
      const compilers = ['cc', 'gcc', 'clang']
      let compilerSeen = false
      for (const compiler of compilers) {
        try {
          await execFileAsync(
            compiler,
            ['-O2', '-o', LINUX_MOUSE_BINARY_PATH, LINUX_MOUSE_SOURCE_PATH, '-lX11'],
            { timeout: 60000 },
          )
          compilerSeen = true
          return LINUX_MOUSE_BINARY_PATH
        } catch (error) {
          if (error?.code === 'ENOENT') continue
          compilerSeen = true
          const stderr = typeof error?.stderr === 'string' ? error.stderr.trim() : ''
          throw new Error(
            `Linux 虚拟鼠标助手编译失败${stderr === '' ? '' : `：${stderr}`}。${LINUX_MOUSE_HINT}`,
          )
        }
      }
      if (!compilerSeen) {
        throw new Error(`找不到 C 编译器（cc/gcc/clang）。${LINUX_MOUSE_HINT}`)
      }
      throw new Error(`Linux 虚拟鼠标助手编译失败。${LINUX_MOUSE_HINT}`)
    }
    return LINUX_MOUSE_BINARY_PATH
  })()
  try {
    return await linuxBuildPromise
  } catch (error) {
    linuxBuildPromise = null
    throw error
  }
}

async function linuxCall(command, params, timeoutMs) {
  if (process.platform !== 'linux') {
    throw new Error(`${UNSUPPORTED_HINT}（当前平台 ${process.platform}）；不会退回移动真实鼠标`)
  }
  if (!isLinuxX11Session()) {
    throw new Error(LINUX_UNSUPPORTED_HINT)
  }
  const binary = await ensureLinuxBinary()
  const args = buildLinuxMouseArgs(command, params)
  let stdout
  try {
    const result = await execFileAsync(binary, args, { timeout: timeoutMs })
    stdout = typeof result.stdout === 'string' ? result.stdout : result.stdout.toString('utf8')
  } catch (error) {
    const stderr = error?.stderr === undefined
      ? ''
      : (typeof error.stderr === 'string' ? error.stderr : error.stderr.toString('utf8')).trim()
    if (/no-display/.test(stderr)) {
      throw new Error('Linux 虚拟鼠标无法连接 X11 DISPLAY（XOpenDisplay 失败）；不会退回移动真实鼠标')
    }
    if (error?.killed === true) {
      throw new Error(`Linux 虚拟鼠标助手执行超时（${timeoutMs}ms）`)
    }
    throw new Error(
      `Linux 虚拟鼠标助手执行失败${stderr === '' ? `：${error?.message ?? String(error)}` : `：${stderr}`}`,
    )
  }
  return parseLinuxMouseResponse(stdout)
}

// ============================================================================
// 公共 API：按平台分流。坐标入参统一为物理像素 + scaleFactor。
// ============================================================================

/** 向坐标所在窗口投递一次鼠标移动（不移动真实光标）。 */
export async function virtualHover(x, y, scaleFactor = 1) {
  if (process.platform === 'darwin') {
    return await callMac('move', { x, y, scaleFactor })
  }
  if (process.platform === 'linux') {
    return await linuxCall('move', { x, y }, DEFAULT_TIMEOUT_MS)
  }
  return await winCall({ cmd: 'move', x, y })
}

/** 向坐标所在窗口投递一次单击或双击（不移动真实光标）。button: 0=左 1=右 2=中。 */
export async function virtualClick({ x, y, button = 0, count = 1, activate = true, scaleFactor = 1 }) {
  if (process.platform === 'darwin') {
    return await callMac('click', { x, y, button, count, scaleFactor })
  }
  if (process.platform === 'linux') {
    return await linuxCall('click', { x, y, button, count }, DEFAULT_TIMEOUT_MS)
  }
  return await winCall({ cmd: 'click', x, y, button, count, activate: activate ? 1 : 0 })
}

/** 从 (fromX, fromY) 按下、分步移动到 (toX, toY) 再抬起（不移动真实光标）。 */
export async function virtualDrag({ fromX, fromY, toX, toY, button = 0, durationMs = 200, scaleFactor = 1 }) {
  if (process.platform === 'darwin') {
    return await callMac('drag', { fromX, fromY, toX, toY, button, durationMs, scaleFactor }, DRAG_TIMEOUT_BASE_MS + durationMs)
  }
  if (process.platform === 'linux') {
    return await linuxCall('drag', { fromX, fromY, toX, toY, button, durationMs }, DRAG_TIMEOUT_BASE_MS + durationMs)
  }
  return await winCall(
    { cmd: 'drag', fromX, fromY, toX, toY, button, durationMs },
    DRAG_TIMEOUT_BASE_MS + durationMs,
  )
}

/** 在坐标所在窗口投递滚轮消息（不移动真实光标）。unit: 0=行 1=像素。 */
export async function virtualScroll({ x, y, vertical = 0, horizontal = 0, unit = 0, scaleFactor = 1 }) {
  if (process.platform === 'darwin') {
    return await callMac('scroll', { x, y, vertical, horizontal, unit, scaleFactor })
  }
  if (process.platform === 'linux') {
    return await linuxCall('scroll', { x, y, vertical, horizontal, unit }, DEFAULT_TIMEOUT_MS)
  }
  return await winCall({ cmd: 'scroll', x, y, vertical, horizontal, unit })
}

/** 关闭常驻助手进程（插件卸载/测试收尾时调用）。macOS 是一次性进程，无需清理。 */
export function disposeVirtualInput() {
  readyPromise = null
  if (helper === null) return
  const current = helper
  helper = null
  try { current.child.stdin.write('{"cmd":"quit"}\n') } catch {}
  try { current.child.kill() } catch {}
}
