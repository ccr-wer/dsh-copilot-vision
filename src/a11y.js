// 无障碍树（Accessibility Tree）：给模型一份语义化的界面快照。
//
// 与视觉差分互补：截图告诉模型「长什么样」，无障碍树告诉模型「是什么控件、叫什么名字、
// 有没有值、焦点在哪、物理坐标在哪」。每个节点带物理像素 bounds 和 center（与 vp_screenshot /
// vp_mouse_click 同一坐标系），模型可以直接把 center 交给虚拟鼠标点击。
//
// 平台：
//   - Windows：UI Automation（ControlViewWalker），PowerShell 加载内置 UIAutomationClient，
//     进程 DPI 感知后 BoundingRectangle 就是物理像素，与截图坐标一致。
//   - 其他平台：目前明确报不支持（后续可接 macOS AXUIElement / Linux AT-SPI）。
//
// 本文件不依赖 robot-ts，也不 import 宿主包，可被测试直接调用。

import { execFile } from 'node:child_process'
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { promisify } from 'node:util'
import { saveA11ySnapshot } from './a11y-store.js'

const execFileAsync = promisify(execFile)

export const A11Y_DEFAULT_MAX_DEPTH = 6
export const A11Y_MAX_DEPTH = 15
export const A11Y_DEFAULT_MAX_NODES = 200
export const A11Y_MAX_NODES = 1000

const HELPER_VERSION = 'v1'
const HELPER_SCRIPT_PATH = join(tmpdir(), `vision-pilot-a11y-windows-${HELPER_VERSION}.ps1`)

const HELPER_SCRIPT = String.raw`param(
  [string]$Mode = 'foreground',
  [int]$X = 0,
  [int]$Y = 0,
  [int]$MaxDepth = 6,
  [int]$MaxNodes = 200,
  [int]$IncludeOffscreen = 0
)
$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch {}
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
Add-Type @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class VpA11yNative {
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X; public int Y; }
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
  [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr value);
  [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern IntPtr WindowFromPoint(POINT p);
  [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr h, uint flags);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  public static void Init() {
    try { SetProcessDpiAwarenessContext(new IntPtr(-4)); }
    catch { try { SetProcessDPIAware(); } catch { } }
  }
  public static IntPtr AtPoint(int x, int y) { POINT p; p.X = x; p.Y = y; return WindowFromPoint(p); }
  public static IntPtr RootOf(IntPtr h) { IntPtr r = GetAncestor(h, 2); return r == IntPtr.Zero ? h : r; }
  public static string TitleOf(IntPtr h) { StringBuilder sb = new StringBuilder(512); GetWindowText(h, sb, 512); return sb.ToString(); }
  public static string ClassOf(IntPtr h) { StringBuilder sb = new StringBuilder(256); GetClassName(h, sb, 256); return sb.ToString(); }
  public static string RectOf(IntPtr h) {
    RECT r;
    if (!GetWindowRect(h, out r)) return "0,0,0,0";
    return r.Left + "," + r.Top + "," + (r.Right - r.Left) + "," + (r.Bottom - r.Top);
  }
}
'@
[VpA11yNative]::Init()

$hwnd = [IntPtr]::Zero
if ($Mode -eq 'point') {
  $hwnd = [VpA11yNative]::RootOf([VpA11yNative]::AtPoint($X, $Y))
} else {
  $hwnd = [VpA11yNative]::RootOf([VpA11yNative]::GetForegroundWindow())
}

$root = $null
if ($hwnd -ne [IntPtr]::Zero) {
  try { $root = [System.Windows.Automation.AutomationElement]::FromHandle($hwnd) } catch { $root = $null }
}
if ($null -eq $root) {
  $root = [System.Windows.Automation.AutomationElement]::RootElement
  if ($null -ne $root) {
    try { $hwnd = [IntPtr]$root.Current.NativeWindowHandle } catch { }
  }
}
if ($null -eq $root) { throw '无法获取无障碍树根元素' }

$walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
$nodes = New-Object System.Collections.ArrayList
$locators = @{}
$state = @{ count = 0; truncated = $false }

function Add-A11yNode($el, $depth, $path) {
  if ($null -eq $el) { return }
  if ($state.count -ge $MaxNodes) { $state.truncated = $true; return }
  $c = $null
  try { $c = $el.Current } catch { return }
  if ($null -eq $c) { return }
  $isOff = $false
  try { $isOff = [bool]$c.IsOffscreen } catch { }
  if ($isOff -and $IncludeOffscreen -eq 0) { return }
  $role = ''
  try { $role = [string]$c.ControlType.ProgrammaticName } catch { }
  if ($role.StartsWith('ControlType.')) { $role = $role.Substring(12) }
  $name = ''
  try { $name = [string]$c.Name } catch { }
  if ($name.Length -gt 300) { $name = $name.Substring(0, 300) }
  $aid = ''
  try { $aid = [string]$c.AutomationId } catch { }
  if ($aid.Length -gt 120) { $aid = $aid.Substring(0, 120) }
  $value = $null
  try {
    $pattern = $null
    if ($el.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$pattern)) {
      $value = [string]$pattern.Current.Value
      if ($value.Length -gt 200) { $value = $value.Substring(0, 200) }
    }
  } catch { $value = $null }
  # 传统 WinForms 控件经 MSAA 桥接时 ControlType 常只报 Pane（.NET Framework 客户端
  # 没有 LegacyIAccessiblePattern）。按窗口类名做一层保守推断，至少把按钮/输入框/文本区分出来。
  if ($role -eq 'Pane') {
    $cls = ''
    try { $cls = [string]$c.ClassName } catch { }
    if ($cls -match 'WindowsForms10\.BUTTON') { $role = 'Button' }
    elseif ($cls -match 'WindowsForms10\.EDIT') { $role = 'Edit' }
    elseif ($cls -match 'WindowsForms10\.STATIC') { $role = 'Text' }
    elseif ($cls -match 'WindowsForms10\.COMBOBOX') { $role = 'ComboBox' }
  }
  $r = $null
  try { $r = $c.BoundingRectangle } catch { $r = $null }
  $bx = 0; $by = 0; $bw = 0; $bh = 0
  if ($null -ne $r -and -not [double]::IsInfinity($r.X) -and -not [double]::IsNaN($r.X)) {
    $bx = [int][math]::Round($r.X)
    $by = [int][math]::Round($r.Y)
    $bw = [int][math]::Round($r.Width)
    $bh = [int][math]::Round($r.Height)
  }
  $enabled = $false
  try { $enabled = [bool]$c.IsEnabled } catch { }
  $focused = $false
  try { $focused = [bool]$c.HasKeyboardFocus } catch { }
  $state.count++
  $ref = ('e' + $state.count)
  $rid = @()
  try { $rid = @($el.GetRuntimeId()) } catch { $rid = @() }
  $locators[$ref] = @{
    path = @($path)
    runtimeId = @($rid)
    role = $role
    name = $name
  }
  $node = [ordered]@{
    ref = $ref
    depth = $depth
    role = $role
    name = $name
    bounds = [ordered]@{ x = $bx; y = $by; width = $bw; height = $bh }
    enabled = $enabled
  }
  if ($aid -ne '') { $node.automationId = $aid }
  if ($null -ne $value) { $node.value = $value }
  if ($bw -gt 0 -and $bh -gt 0) {
    $node.center = [ordered]@{ x = ($bx + [int]($bw / 2)); y = ($by + [int]($bh / 2)) }
  }
  if ($focused) { $node.focused = $true }
  [void]$nodes.Add($node)
  if ($depth -ge $MaxDepth) { return }
  $child = $null
  try { $child = $walker.GetFirstChild($el) } catch { $child = $null }
  $childIndex = 0
  while ($null -ne $child) {
    if ($state.count -ge $MaxNodes) { $state.truncated = $true; return }
    Add-A11yNode $child ($depth + 1) @($path + $childIndex)
    $childIndex += 1
    try { $child = $walker.GetNextSibling($child) } catch { $child = $null }
  }
}

Add-A11yNode $root 0 @()

$wTitle = ''
$wClass = ''
$wx = 0; $wy = 0; $ww = 0; $wh = 0
if ($hwnd -ne [IntPtr]::Zero) {
  $wTitle = [VpA11yNative]::TitleOf($hwnd)
  $wClass = [VpA11yNative]::ClassOf($hwnd)
  $parts = ([VpA11yNative]::RectOf($hwnd)) -split ','
  if ($parts.Length -eq 4) {
    $wx = [int]$parts[0]; $wy = [int]$parts[1]; $ww = [int]$parts[2]; $wh = [int]$parts[3]
  }
} else {
  try {
    $rr = $root.Current.BoundingRectangle
    $wx = [int][math]::Round($rr.X); $wy = [int][math]::Round($rr.Y)
    $ww = [int][math]::Round($rr.Width); $wh = [int][math]::Round($rr.Height)
  } catch { }
}

$result = [ordered]@{
  source = $Mode
  window = [ordered]@{
    title = $wTitle
    className = $wClass
    hwnd = $hwnd.ToInt64()
    bounds = [ordered]@{ x = $wx; y = $wy; width = $ww; height = $wh }
  }
  nodeCount = $nodes.Count
  truncated = [bool]$state.truncated
  nodes = @($nodes)
  locators = $locators
}
[Console]::Out.WriteLine(($result | ConvertTo-Json -Compress -Depth 8))
`

function validateOptions(args) {
  const maxDepth = args.maxDepth ?? A11Y_DEFAULT_MAX_DEPTH
  const maxNodes = args.maxNodes ?? A11Y_DEFAULT_MAX_NODES
  if (!Number.isInteger(maxDepth) || maxDepth < 1 || maxDepth > A11Y_MAX_DEPTH) {
    throw new Error(`vp_a11y_tree: maxDepth 必须是 1~${A11Y_MAX_DEPTH} 的整数，收到 ${maxDepth}`)
  }
  if (!Number.isInteger(maxNodes) || maxNodes < 1 || maxNodes > A11Y_MAX_NODES) {
    throw new Error(`vp_a11y_tree: maxNodes 必须是 1~${A11Y_MAX_NODES} 的整数，收到 ${maxNodes}`)
  }
  const hasX = args.x !== undefined
  const hasY = args.y !== undefined
  if (hasX !== hasY) {
    throw new Error('vp_a11y_tree: x 与 y 必须同时提供（按坐标指定目标窗口），或同时省略（取前台窗口）')
  }
  let point
  if (hasX) {
    if (!Number.isFinite(args.x) || !Number.isFinite(args.y) || args.x < 0 || args.y < 0) {
      throw new Error(`vp_a11y_tree: x/y 必须是非负有限数字，收到 x=${args.x}, y=${args.y}`)
    }
    point = { x: Math.round(args.x), y: Math.round(args.y) }
  }
  return {
    mode: point === undefined ? 'foreground' : 'point',
    point,
    maxDepth,
    maxNodes,
    includeOffscreen: args.includeOffscreen === true,
  }
}

function parseHelperOutput(stdout) {
  const lines = String(stdout ?? '').split('\n').map((line) => line.trim()).filter((line) => line !== '')
  if (lines.length === 0) throw new Error('无障碍树助手没有返回任何内容')
  // 取最后一行可解析的 JSON，容忍 PowerShell 偶发的杂散输出。
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const parsed = JSON.parse(lines[i])
      if (parsed !== null && typeof parsed === 'object' && Array.isArray(parsed.nodes)) return parsed
    } catch {
      // 继续向前找
    }
  }
  throw new Error(`无障碍树助手返回了无法解析的结果：${lines.at(-1).slice(0, 200)}`)
}

// ============================================================================
// macOS：clang 编译的 AXUIElement C 助手
// ============================================================================

const MAC_HELPER_VERSION = 'v1'
const MAC_SOURCE_PATH = join(tmpdir(), `vision-pilot-a11y-mac-${MAC_HELPER_VERSION}.c`)
const MAC_BINARY_PATH = join(tmpdir(), `vision-pilot-a11y-mac-${MAC_HELPER_VERSION}`)
const MAC_TIMEOUT_MS = 30000

const MAC_TRUST_HINT =
  'macOS 未授予辅助功能权限：请在「系统设置 → 隐私与安全性 → 辅助功能」中勾选宿主应用（如 Terminal / DSH），' +
  '授权后重启宿主进程再试'

const MAC_HELPER_SOURCE = String.raw`
#include <ApplicationServices/ApplicationServices.h>
#include <CoreGraphics/CoreGraphics.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <stdbool.h>

static void fail(const char *message) {
  fprintf(stderr, "%s\n", message);
  exit(2);
}

static CFTypeRef copy_attr(AXUIElementRef el, CFStringRef attr) {
  CFTypeRef value = NULL;
  AXError err = AXUIElementCopyAttributeValue(el, attr, &value);
  if (err != kAXErrorSuccess) return NULL;
  return value;
}

static void copy_string_attr(AXUIElementRef el, CFStringRef attr, char *out, size_t out_len) {
  out[0] = '\0';
  CFTypeRef value = copy_attr(el, attr);
  if (value == NULL) return;
  if (CFGetTypeID(value) == CFStringGetTypeID()) {
    CFStringGetCString((CFStringRef)value, out, (CFIndex)out_len, kCFStringEncodingUTF8);
  }
  CFRelease(value);
}

static void copy_value_string(AXUIElementRef el, char *out, size_t out_len) {
  out[0] = '\0';
  CFTypeRef value = copy_attr(el, kAXValueAttribute);
  if (value == NULL) return;
  CFTypeID tid = CFGetTypeID(value);
  if (tid == CFStringGetTypeID()) {
    CFStringGetCString((CFStringRef)value, out, (CFIndex)out_len, kCFStringEncodingUTF8);
  } else if (tid == CFNumberGetTypeID() || tid == CFBooleanGetTypeID()) {
    CFStringRef desc = CFCopyDescription(value);
    if (desc != NULL) {
      CFStringGetCString(desc, out, (CFIndex)out_len, kCFStringEncodingUTF8);
      CFRelease(desc);
    }
  }
  CFRelease(value);
}

static bool copy_bool_attr(AXUIElementRef el, CFStringRef attr, bool fallback) {
  CFTypeRef value = copy_attr(el, attr);
  if (value == NULL) return fallback;
  bool result = fallback;
  if (CFGetTypeID(value) == CFBooleanGetTypeID()) {
    result = CFBooleanGetValue((CFBooleanRef)value);
  }
  CFRelease(value);
  return result;
}

typedef struct { double x, y, w, h; bool valid; } Rect;

static Rect copy_rect(AXUIElementRef el) {
  Rect r = {0, 0, 0, 0, false};
  CFTypeRef pos = copy_attr(el, kAXPositionAttribute);
  CFTypeRef size = copy_attr(el, kAXSizeAttribute);
  if (pos != NULL && size != NULL) {
    CGPoint p;
    CGSize s;
    if (AXValueGetValue((AXValueRef)pos, kAXValueCGPointType, &p) &&
        AXValueGetValue((AXValueRef)size, kAXValueCGSizeType, &s)) {
      r.x = p.x; r.y = p.y; r.w = s.width; r.h = s.height; r.valid = true;
    }
  }
  if (pos != NULL) CFRelease(pos);
  if (size != NULL) CFRelease(size);
  return r;
}

static void json_string(FILE *out, const char *s) {
  fputc('"', out);
  for (const unsigned char *p = (const unsigned char *)s; *p; p++) {
    unsigned char c = *p;
    if (c == '"') fputs("\\\"", out);
    else if (c == '\\') fputs("\\\\", out);
    else if (c == '\n') fputs("\\n", out);
    else if (c == '\r') fputs("\\r", out);
    else if (c == '\t') fputs("\\t", out);
    else if (c < 0x20) fprintf(out, "\\u%04x", c);
    else fputc(c, out);
  }
  fputc('"', out);
}

static void strip_ax_prefix(char *s) {
  if (strncmp(s, "AX", 2) == 0 && s[2] != '\0') memmove(s, s + 2, strlen(s + 2) + 1);
}

static void map_role(char *role) {
  if (strcmp(role, "TextField") == 0) strcpy(role, "Edit");
  else if (strcmp(role, "TextArea") == 0) strcpy(role, "Edit");
  else if (strcmp(role, "StaticText") == 0) strcpy(role, "Text");
  else if (strcmp(role, "PopUpButton") == 0) strcpy(role, "ComboBox");
  else if (strcmp(role, "MenuBarItem") == 0) strcpy(role, "MenuItem");
  else if (strcmp(role, "Outline") == 0) strcpy(role, "Tree");
  else if (strcmp(role, "Row") == 0) strcpy(role, "ListItem");
  else if (strcmp(role, "Column") == 0) strcpy(role, "Header");
  else if (strcmp(role, "ScrollArea") == 0) strcpy(role, "Pane");
  else if (strcmp(role, "SplitGroup") == 0) strcpy(role, "Group");
  else if (strcmp(role, "WebArea") == 0) strcpy(role, "Document");
}

typedef struct {
  int max_depth;
  int max_nodes;
  bool include_offscreen;
  int count;
  bool truncated;
  FILE *out;
  bool first;
} WalkState;

static void emit_node(WalkState *st, AXUIElementRef el, int depth, Rect r, const int *path, int path_len) {
  char role[64] = "";
  char title[300] = "";
  char desc[300] = "";
  char value[200] = "";
  char ident[120] = "";
  copy_string_attr(el, kAXRoleAttribute, role, sizeof(role));
  strip_ax_prefix(role);
  map_role(role);
  copy_string_attr(el, kAXTitleAttribute, title, sizeof(title));
  copy_string_attr(el, kAXDescriptionAttribute, desc, sizeof(desc));
  copy_value_string(el, value, sizeof(value));
  copy_string_attr(el, kAXIdentifierAttribute, ident, sizeof(ident));
  bool enabled = copy_bool_attr(el, kAXEnabledAttribute, true);
  bool focused = copy_bool_attr(el, kAXFocusedAttribute, false);
  const char *name = title;
  if (name[0] == '\0') name = desc;
  if (name[0] == '\0' && strcmp(role, "Text") == 0) name = value;
  if (!st->first) fputc(',', st->out);
  st->first = false;
  fprintf(st->out, "{\"depth\":%d,\"path\":[", depth);
  for (int pi = 0; pi < path_len; pi++) {
    if (pi > 0) fputc(',', st->out);
    fprintf(st->out, "%d", path[pi]);
  }
  fputs("],\"role\":", st->out);
  json_string(st->out, role);
  fputs(",\"name\":", st->out);
  json_string(st->out, name);
  if (ident[0] != '\0') {
    fputs(",\"automationId\":", st->out);
    json_string(st->out, ident);
  }
  if (value[0] != '\0') {
    fputs(",\"value\":", st->out);
    json_string(st->out, value);
  }
  if (r.valid) {
    fprintf(st->out, ",\"bounds\":{\"x\":%.2f,\"y\":%.2f,\"width\":%.2f,\"height\":%.2f}", r.x, r.y, r.w, r.h);
  }
  fprintf(st->out, ",\"enabled\":%s", enabled ? "true" : "false");
  if (focused) fputs(",\"focused\":true", st->out);
  fputc('}', st->out);
}

static void walk(WalkState *st, AXUIElementRef el, int depth, int *path, int path_len) {
  if (el == NULL) return;
  if (st->count >= st->max_nodes) { st->truncated = true; return; }
  Rect r = copy_rect(el);
  bool visible = r.valid && r.w > 0 && r.h > 0;
  if (st->include_offscreen || visible) {
    emit_node(st, el, depth, r, path, path_len);
    st->count++;
  }
  if (depth >= st->max_depth) return;
  CFTypeRef children = copy_attr(el, kAXChildrenAttribute);
  if (children != NULL && CFGetTypeID(children) == CFArrayGetTypeID()) {
    CFIndex n = CFArrayGetCount((CFArrayRef)children);
    for (CFIndex i = 0; i < n; i++) {
      if (st->count >= st->max_nodes) { st->truncated = true; break; }
      AXUIElementRef child = (AXUIElementRef)CFArrayGetValueAtIndex((CFArrayRef)children, i);
      if (child != NULL && path_len < 32) {
        path[path_len] = (int)i;
        walk(st, child, depth + 1, path, path_len + 1);
      }
    }
  }
  if (children != NULL) CFRelease(children);
}

static bool rect_contains(Rect r, double x, double y) {
  return r.valid && x >= r.x && y >= r.y && x < r.x + r.w && y < r.y + r.h;
}

static AXUIElementRef copy_window_for_point(AXUIElementRef app, double x, double y) {
  AXUIElementRef result = NULL;
  CFTypeRef windows = copy_attr(app, kAXWindowsAttribute);
  if (windows != NULL && CFGetTypeID(windows) == CFArrayGetTypeID()) {
    CFIndex n = CFArrayGetCount((CFArrayRef)windows);
    for (CFIndex i = 0; i < n; i++) {
      AXUIElementRef w = (AXUIElementRef)CFArrayGetValueAtIndex((CFArrayRef)windows, i);
      if (w == NULL) continue;
      Rect r = copy_rect(w);
      if (rect_contains(r, x, y)) {
        result = w;
        CFRetain(result);
        break;
      }
    }
  }
  if (windows != NULL) CFRelease(windows);
  return result;
}

static AXUIElementRef copy_focused_window(AXUIElementRef app) {
  CFTypeRef w = copy_attr(app, kAXFocusedWindowAttribute);
  if (w == NULL) return NULL;
  if (CFGetTypeID(w) == AXUIElementGetTypeID()) return (AXUIElementRef)w;
  CFRelease(w);
  return NULL;
}

static AXUIElementRef copy_first_window(AXUIElementRef app) {
  AXUIElementRef result = NULL;
  CFTypeRef windows = copy_attr(app, kAXWindowsAttribute);
  if (windows != NULL && CFGetTypeID(windows) == CFArrayGetTypeID() && CFArrayGetCount((CFArrayRef)windows) > 0) {
    AXUIElementRef w = (AXUIElementRef)CFArrayGetValueAtIndex((CFArrayRef)windows, 0);
    if (w != NULL) {
      result = w;
      CFRetain(result);
    }
  }
  if (windows != NULL) CFRelease(windows);
  return result;
}

static int window_index_of(AXUIElementRef app, AXUIElementRef root) {
  int found = -1;
  CFTypeRef windows = copy_attr(app, kAXWindowsAttribute);
  if (windows != NULL && CFGetTypeID(windows) == CFArrayGetTypeID()) {
    CFIndex n = CFArrayGetCount((CFArrayRef)windows);
    for (CFIndex i = 0; i < n; i++) {
      AXUIElementRef w = (AXUIElementRef)CFArrayGetValueAtIndex((CFArrayRef)windows, i);
      if (w != NULL && CFEqual(w, root)) { found = (int)i; break; }
    }
  }
  if (windows != NULL) CFRelease(windows);
  return found;
}

int main(int argc, char **argv) {
  if (argc < 2) fail("missing command");
  if (!AXIsProcessTrusted()) fail("not-trusted");
  if (strcmp(argv[1], "a11y-action") == 0) {
    if (argc < 7) fail("usage: a11y-action pid windowIndex pathCsv action [value]");
    pid_t apid = (pid_t)atoi(argv[2]);
    int win_index = atoi(argv[3]);
    const char *path_csv = argv[4];
    const char *action = argv[5];
    const char *value = argv[6];
    AXUIElementRef app2 = AXUIElementCreateApplication(apid);
    if (app2 == NULL) fail("no-window");
    CFTypeRef wins = copy_attr(app2, kAXWindowsAttribute);
    AXUIElementRef el = NULL;
    if (wins != NULL && CFGetTypeID(wins) == CFArrayGetTypeID()) {
      CFIndex n = CFArrayGetCount((CFArrayRef)wins);
      if (win_index >= 0 && win_index < n) {
        el = (AXUIElementRef)CFArrayGetValueAtIndex((CFArrayRef)wins, win_index);
        if (el != NULL) CFRetain(el);
      }
    }
    if (wins != NULL) CFRelease(wins);
    CFRelease(app2);
    if (el == NULL) fail("element path no longer exists");
    if (path_csv[0] != '\0') {
      char buf[512];
      strncpy(buf, path_csv, sizeof(buf) - 1);
      buf[sizeof(buf) - 1] = '\0';
      char *token = strtok(buf, ",");
      while (token != NULL) {
        int idx = atoi(token);
        CFTypeRef children = copy_attr(el, kAXChildrenAttribute);
        AXUIElementRef next = NULL;
        if (children != NULL && CFGetTypeID(children) == CFArrayGetTypeID()) {
          CFIndex cn = CFArrayGetCount((CFArrayRef)children);
          if (idx >= 0 && idx < cn) {
            next = (AXUIElementRef)CFArrayGetValueAtIndex((CFArrayRef)children, idx);
            if (next != NULL) CFRetain(next);
          }
        }
        if (children != NULL) CFRelease(children);
        CFRelease(el);
        el = next;
        if (el == NULL) fail("element path no longer exists");
        token = strtok(NULL, ",");
      }
    }
    int ok = 0;
    if (strcmp(action, "invoke") == 0 || strcmp(action, "toggle") == 0 ||
        strcmp(action, "select") == 0 || strcmp(action, "expand") == 0 ||
        strcmp(action, "collapse") == 0) {
      ok = AXUIElementPerformAction(el, kAXPressAction) == kAXErrorSuccess;
    } else if (strcmp(action, "focus") == 0) {
      ok = AXUIElementSetAttributeValue(el, kAXFocusedAttribute, kCFBooleanTrue) == kAXErrorSuccess;
      if (!ok) ok = AXUIElementPerformAction(el, kAXPressAction) == kAXErrorSuccess;
    } else if (strcmp(action, "scroll_into_view") == 0) {
      ok = AXUIElementPerformAction(el, CFSTR("AXScrollToVisible")) == kAXErrorSuccess;
      if (!ok) ok = AXUIElementPerformAction(el, kAXPressAction) == kAXErrorSuccess;
    } else if (strcmp(action, "set_value") == 0) {
      CFStringRef str = CFStringCreateWithCString(kCFAllocatorDefault, value, kCFStringEncodingUTF8);
      if (str != NULL) {
        ok = AXUIElementSetAttributeValue(el, kAXValueAttribute, str) == kAXErrorSuccess;
        CFRelease(str);
      }
    }
    CFRelease(el);
    if (ok) printf("{\"ok\":true}\n");
    else printf("{\"ok\":false,\"error\":\"pattern-unsupported\"}\n");
    fflush(stdout);
    return 0;
  }
  if (argc < 8) fail("usage: a11y-tree mode x y maxDepth maxNodes includeOffscreen");
  const char *mode = argv[1];
  double x = atof(argv[2]);
  double y = atof(argv[3]);
  int max_depth = atoi(argv[4]);
  int max_nodes = atoi(argv[5]);
  int include_offscreen = atoi(argv[6]);
  (void)argc;

  AXUIElementRef app = NULL;
  AXUIElementRef root = NULL;
  pid_t pid = 0;
  if (strcmp(mode, "point") == 0) {
    AXUIElementRef system = AXUIElementCreateSystemWide();
    AXUIElementRef at = NULL;
    AXError err = AXUIElementCopyElementAtPosition(system, (float)x, (float)y, &at);
    CFRelease(system);
    if (err != kAXErrorSuccess || at == NULL) fail("no-window");
    AXUIElementGetPid(at, &pid);
    app = AXUIElementCreateApplication(pid);
    if (app == NULL) fail("no-window");
    root = copy_window_for_point(app, x, y);
    if (root == NULL) root = copy_focused_window(app);
    if (root == NULL) { root = at; CFRetain(root); }
    CFRelease(at);
  } else {
    AXUIElementRef system = AXUIElementCreateSystemWide();
    CFTypeRef focused_app = copy_attr(system, kAXFocusedApplicationAttribute);
    CFRelease(system);
    if (focused_app != NULL && CFGetTypeID(focused_app) == AXUIElementGetTypeID()) {
      app = (AXUIElementRef)focused_app;
    } else {
      if (focused_app != NULL) CFRelease(focused_app);
      CFArrayRef windows = CGWindowListCopyWindowInfo(kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements, kCGNullWindowID);
      pid_t front_pid = 0;
      if (windows != NULL) {
        CFIndex n = CFArrayGetCount(windows);
        for (CFIndex i = 0; i < n; i++) {
          CFDictionaryRef w = (CFDictionaryRef)CFArrayGetValueAtIndex(windows, i);
          int layer = 0;
          CFNumberRef layer_num = (CFNumberRef)CFDictionaryGetValue(w, kCGWindowLayer);
          if (layer_num != NULL) CFNumberGetValue(layer_num, kCFNumberIntType, &layer);
          if (layer != 0) continue;
          CFNumberRef pid_num = (CFNumberRef)CFDictionaryGetValue(w, kCGWindowOwnerPID);
          if (pid_num != NULL && CFNumberGetValue(pid_num, kCFNumberIntType, &front_pid)) break;
        }
        CFRelease(windows);
      }
      if (front_pid <= 0) fail("no-window");
      pid = front_pid;
      app = AXUIElementCreateApplication(pid);
    }
    if (app == NULL) fail("no-window");
    if (pid == 0) AXUIElementGetPid(app, &pid);
    root = copy_focused_window(app);
    if (root == NULL) root = copy_first_window(app);
    if (root == NULL) { root = app; CFRetain(root); }
  }
  if (pid == 0 && app != NULL) AXUIElementGetPid(app, &pid);

  char wtitle[512] = "";
  char wclass[128] = "";
  char role_buf[64] = "";
  copy_string_attr(root, kAXTitleAttribute, wtitle, sizeof(wtitle));
  if (wtitle[0] == '\0' && app != NULL) copy_string_attr(app, kAXTitleAttribute, wtitle, sizeof(wtitle));
  copy_string_attr(root, kAXSubroleAttribute, wclass, sizeof(wclass));
  strip_ax_prefix(wclass);
  if (wclass[0] == '\0') {
    copy_string_attr(root, kAXRoleAttribute, role_buf, sizeof(role_buf));
    strip_ax_prefix(role_buf);
    strncpy(wclass, role_buf, sizeof(wclass) - 1);
  }
  Rect wr = copy_rect(root);

  WalkState st;
  st.max_depth = max_depth;
  st.max_nodes = max_nodes;
  st.include_offscreen = include_offscreen != 0;
  st.count = 0;
  st.truncated = false;
  st.out = stdout;
  st.first = true;

  fputs("{\"window\":{\"title\":", stdout);
  json_string(stdout, wtitle);
  fputs(",\"className\":", stdout);
  json_string(stdout, wclass);
  fprintf(stdout, ",\"pid\":%d,\"bounds\":{\"x\":%.2f,\"y\":%.2f,\"width\":%.2f,\"height\":%.2f}},\"nodes\":[", pid, wr.x, wr.y, wr.w, wr.h);
  int path_stack[32];
  walk(&st, root, 0, path_stack, 0);
  fputs("],\"truncated\":", stdout);
  fputs(st.truncated ? "true" : "false", stdout);
  fprintf(stdout, ",\"windowIndex\":%d}\n", window_index_of(app, root));

  if (root != NULL) CFRelease(root);
  if (app != NULL) CFRelease(app);
  return 0;
}
`

/** 物理像素坐标 → macOS 逻辑点（AX 坐标用点）。 */
export function macA11yPointToLogical(point, scaleFactor) {
  if (!Number.isFinite(scaleFactor) || scaleFactor <= 0) {
    throw new Error(`macA11yPointToLogical: scaleFactor 必须是正数，收到 ${scaleFactor}`)
  }
  if (!Number.isFinite(point?.x) || !Number.isFinite(point?.y)) {
    throw new Error(`macA11yPointToLogical: 坐标必须是有限数字，收到 ${JSON.stringify(point)}`)
  }
  return {
    x: Math.round((point.x / scaleFactor) * 100) / 100,
    y: Math.round((point.y / scaleFactor) * 100) / 100,
  }
}

/** macOS AX 逻辑点矩形 → 插件统一的物理像素矩形（四舍五入到整数）。 */
export function macA11yBoundsToPhysical(bounds, scaleFactor) {
  if (!Number.isFinite(scaleFactor) || scaleFactor <= 0) {
    throw new Error(`macA11yBoundsToPhysical: scaleFactor 必须是正数，收到 ${scaleFactor}`)
  }
  if (bounds === null || typeof bounds !== 'object') {
    throw new Error('macA11yBoundsToPhysical: bounds 必须是 {x,y,width,height} 对象')
  }
  for (const key of ['x', 'y', 'width', 'height']) {
    if (!Number.isFinite(bounds[key])) {
      throw new Error(`macA11yBoundsToPhysical: bounds.${key} 必须是有限数字，收到 ${bounds[key]}`)
    }
  }
  return {
    x: Math.round(bounds.x * scaleFactor),
    y: Math.round(bounds.y * scaleFactor),
    width: Math.round(bounds.width * scaleFactor),
    height: Math.round(bounds.height * scaleFactor),
  }
}

/** 构造 macOS AX 助手的命令行参数（纯函数，可跨平台测试）。 */
export function buildMacA11yArgs(options) {
  const logical = options.mode === 'point'
    ? macA11yPointToLogical(options.point, options.scaleFactor ?? 1)
    : { x: 0, y: 0 }
  return [
    'a11y-tree',
    options.mode,
    String(logical.x),
    String(logical.y),
    String(options.maxDepth),
    String(options.maxNodes),
    options.includeOffscreen ? '1' : '0',
  ]
}

function parseNodeJsonOutput(stdout, label) {
  const lines = String(stdout ?? '').split('\n').map((line) => line.trim()).filter((line) => line !== '')
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const parsed = JSON.parse(lines[i])
      if (parsed !== null && typeof parsed === 'object' && Array.isArray(parsed.nodes)) return parsed
    } catch {
      // 继续向前找
    }
  }
  throw new Error(`${label}返回了无法解析的结果`)
}

/** 解析 mac 助手 stdout 的 JSON（取最后一行可解析对象）。 */
export function parseMacA11yOutput(stdout) {
  return parseNodeJsonOutput(stdout, 'macOS 无障碍树助手')
}

/** 解析 Linux AT-SPI 助手 stdout 的 JSON。 */
export function parseLinuxA11yOutput(stdout) {
  return parseNodeJsonOutput(stdout, 'Linux 无障碍树助手')
}

/**
 * 通用归一化：ref 重新编号 e1..，bounds/center 按 scaleFactor 换算（Linux factor=1）。
 * 同时把原生定位符 path 收进 locators（不进公开结果），供 vp_a11y_action 重新定位元素。
 * 返回 { result, locators }。
 */
function normalizeA11ySnapshot(parsed, { platform, options, scaleFactor }) {
  const windowBounds = macA11yBoundsToPhysical(
    parsed.window?.bounds ?? { x: 0, y: 0, width: 0, height: 0 },
    scaleFactor,
  )
  const locators = {}
  const nodes = parsed.nodes.map((node, index) => {
    const bounds = macA11yBoundsToPhysical(
      node.bounds ?? { x: 0, y: 0, width: 0, height: 0 },
      scaleFactor,
    )
    const ref = `e${index + 1}`
    const out = {
      ref,
      depth: Number.isInteger(node.depth) ? node.depth : 0,
      role: String(node.role ?? ''),
      name: String(node.name ?? ''),
      bounds,
      enabled: node.enabled !== false,
    }
    if (typeof node.automationId === 'string' && node.automationId !== '') out.automationId = node.automationId
    if (typeof node.value === 'string' && node.value !== '') out.value = node.value
    if (bounds.width > 0 && bounds.height > 0) {
      out.center = {
        x: bounds.x + Math.floor(bounds.width / 2),
        y: bounds.y + Math.floor(bounds.height / 2),
      }
    }
    if (node.focused === true) out.focused = true
    const path = Array.isArray(node.path) ? node.path.map((v) => Number(v)).filter((v) => Number.isInteger(v)) : []
    if (platform === 'darwin') {
      locators[ref] = {
        pid: Number(parsed.window?.pid ?? 0),
        windowIndex: Number(parsed.window?.windowIndex ?? -1),
        path,
        role: out.role,
      }
    } else if (platform === 'linux') {
      locators[ref] = { path, role: out.role }
    }
    return out
  })
  return {
    result: {
      platform,
      source: options.mode,
      window: {
        title: String(parsed.window?.title ?? ''),
        className: String(parsed.window?.className ?? ''),
        hwnd: Number(parsed.window?.pid ?? 0),
        bounds: windowBounds,
      },
      nodeCount: nodes.length,
      truncated: parsed.truncated === true,
      nodes,
    },
    locators,
  }
}

/** 通用归一化（只要公开结果）。 */
function normalizeA11yResult(parsed, options) {
  return normalizeA11ySnapshot(parsed, options).result
}

/**
 * 把 mac 助手返回的逻辑点结果归一化成工具统一格式：
 * ref 重新编号 e1..，bounds/center 全部换算为物理像素。
 */
export function normalizeMacA11yResult(parsed, { options, scaleFactor }) {
  return normalizeA11yResult(parsed, { platform: 'darwin', options, scaleFactor })
}

/** Linux AT-SPI 助手已经返回屏幕像素坐标，归一化时乘以 1。 */
export function normalizeLinuxA11yResult(parsed, { options }) {
  return normalizeA11yResult(parsed, { platform: 'linux', options, scaleFactor: 1 })
}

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

async function ensureMacA11yBinary() {
  if (process.platform !== 'darwin') {
    throw new Error(`vp_a11y_tree: 无障碍树目前仅支持 Windows、macOS 与 Linux（当前平台 ${process.platform}）`)
  }
  if (macBuildPromise !== null) return await macBuildPromise
  macBuildPromise = (async () => {
    let sourceChanged = true
    try {
      sourceChanged = readFileSync(MAC_SOURCE_PATH, 'utf8') !== MAC_HELPER_SOURCE
    } catch {
      sourceChanged = true
    }
    if (sourceChanged) writeFileSync(MAC_SOURCE_PATH, MAC_HELPER_SOURCE, 'utf8')
    if (needsMacBuild()) {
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
            'macOS 无障碍树需要 Xcode Command Line Tools（找不到 clang）：请先运行 xcode-select --install，装好后重试',
          )
        }
        const stderr = typeof error?.stderr === 'string' ? error.stderr.trim() : ''
        throw new Error(
          `macOS 无障碍树助手编译失败${stderr === '' ? '' : `：${stderr}`}` +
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

async function readMacScaleFactor() {
  try {
    const { loadRobotTs } = await import('./robot-ts.js')
    const { Session } = loadRobotTs()
    const session = await Session.create()
    try {
      const primary = await session.screen.primaryMonitor()
      return primary.scaleFactor
    } finally {
      await session.dispose()
    }
  } catch (error) {
    throw new Error(
      `vp_a11y_tree: 无法读取主屏 scaleFactor 以换算 macOS 坐标：${error instanceof Error ? error.message : String(error)}`,
    )
  }
}

async function macCaptureTree(options, scaleFactor) {
  const binary = await ensureMacA11yBinary()
  const argv = buildMacA11yArgs({ ...options, scaleFactor })
  let stdout
  try {
    const result = await execFileAsync(binary, argv, { timeout: MAC_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024 })
    stdout = typeof result.stdout === 'string' ? result.stdout : result.stdout.toString('utf8')
  } catch (error) {
    const stderr = error?.stderr === undefined
      ? ''
      : (typeof error.stderr === 'string' ? error.stderr : error.stderr.toString('utf8')).trim()
    if (/not-trusted/i.test(stderr)) {
      throw new Error(`vp_a11y_tree: ${MAC_TRUST_HINT}`)
    }
    if (/no-window/i.test(stderr)) {
      throw new Error('vp_a11y_tree: 目标坐标下没有找到可见窗口（macOS 只读取屏幕上存在的窗口）')
    }
    if (error?.killed === true) {
      throw new Error(`vp_a11y_tree: macOS 无障碍树读取超时（${MAC_TIMEOUT_MS}ms）`)
    }
    throw new Error(
      `vp_a11y_tree: macOS 无障碍树读取失败${stderr === '' ? `：${error?.message ?? String(error)}` : `：${stderr}`}`,
    )
  }
  const parsed = parseMacA11yOutput(stdout)
  const { result, locators } = normalizeA11ySnapshot(parsed, { platform: 'darwin', options, scaleFactor })
  return {
    result,
    snapshot: {
      platform: 'darwin',
      source: options.mode,
      options,
      scaleFactor,
      window: result.window,
      nodes: result.nodes,
      locators,
    },
  }
}

// ============================================================================
// Linux：AT-SPI（python3-pyatspi）无障碍树
// ============================================================================

const LINUX_HELPER_VERSION = 'v1'
const LINUX_SCRIPT_PATH = join(tmpdir(), `vision-pilot-a11y-linux-${LINUX_HELPER_VERSION}.py`)
const LINUX_TIMEOUT_MS = 30000

const LINUX_DEP_HINT =
  'Linux 无障碍树需要 python3 与 pyatspi：Debian/Ubuntu 可执行 sudo apt install python3-pyatspi at-spi2-core；' +
  '同时需要在桌面设置中启用辅助功能（部分桌面需 org.a11y.Status.IsEnabled=true）'

/** 构造 Linux AT-SPI 助手的命令行参数（AT-SPI 坐标本身是屏幕像素，直接传）。 */
export function buildLinuxA11yArgs(options) {
  const x = options.mode === 'point' ? Math.round(options.point.x) : 0
  const y = options.mode === 'point' ? Math.round(options.point.y) : 0
  return [
    'a11y-tree',
    options.mode,
    String(x),
    String(y),
    String(options.maxDepth),
    String(options.maxNodes),
    options.includeOffscreen ? '1' : '0',
  ]
}

export const LINUX_HELPER_SOURCE = String.raw`import sys
import json

try:
    import pyatspi
except Exception as exc:
    message = str(exc)
    if 'pyatspi' in message and ('No module' in message or 'not found' in message.lower()):
        sys.stderr.write('no-pyatspi\n')
    else:
        sys.stderr.write('pyatspi-import-failed: ' + message + '\n')
    sys.exit(3)

ROLE_MAP = {
    'push button': 'Button',
    'button': 'Button',
    'text': 'Text',
    'label': 'Text',
    'static': 'Text',
    'heading': 'Text',
    'entry': 'Edit',
    'password text': 'Edit',
    'text field': 'Edit',
    'check box': 'CheckBox',
    'radio button': 'RadioButton',
    'combo box': 'ComboBox',
    'menu item': 'MenuItem',
    'menu': 'Menu',
    'menu bar': 'MenuBar',
    'frame': 'Window',
    'window': 'Window',
    'dialog': 'Window',
    'alert': 'Window',
    'file chooser': 'Window',
    'panel': 'Pane',
    'filler': 'Pane',
    'scroll pane': 'Pane',
    'viewport': 'Pane',
    'list': 'List',
    'list item': 'ListItem',
    'tree': 'Tree',
    'tree item': 'TreeItem',
    'table': 'Table',
    'table cell': 'DataItem',
    'column header': 'HeaderItem',
    'row header': 'HeaderItem',
    'page tab': 'TabItem',
    'page tab list': 'Tab',
    'link': 'Hyperlink',
    'tool bar': 'ToolBar',
    'status bar': 'StatusBar',
    'progress bar': 'ProgressBar',
    'slider': 'Slider',
    'spin button': 'Spinner',
    'icon': 'Image',
    'image': 'Image',
    'document frame': 'Document',
    'document web': 'Document',
    'document text': 'Document',
    'section': 'Group',
    'grouping': 'Group',
}

def prop(obj, names, default=None):
    for name in names:
        try:
            value = getattr(obj, name)
        except Exception:
            continue
        if callable(value):
            try:
                value = value()
            except Exception:
                continue
        if value is not None:
            return value
    return default

def get_name(acc):
    value = prop(acc, ['name', 'getName'], '')
    return '' if value is None else str(value)[:300]

def get_description(acc):
    value = prop(acc, ['description', 'getDescription'], '')
    return '' if value is None else str(value)[:300]

def get_role_raw(acc):
    value = prop(acc, ['getRoleName', 'roleName'], '')
    if value:
        return str(value)
    try:
        role_id = acc.getRole()
        for attr in dir(pyatspi):
            if attr.startswith('ROLE_') and getattr(pyatspi, attr) == role_id:
                return attr[5:].replace('_', ' ')
    except Exception:
        pass
    return ''

def get_state_set(acc):
    try:
        return acc.getState()
    except Exception:
        return prop(acc, ['state'], None)

def has_state(states, name):
    if states is None:
        return False
    state = getattr(pyatspi, name, None)
    if state is None:
        return False
    try:
        return bool(states.contains(state))
    except Exception:
        return False

def child_count(acc):
    value = prop(acc, ['childCount', 'getChildCount'], 0)
    try:
        return int(value)
    except Exception:
        return 0

def child_at(acc, index):
    try:
        return acc.getChildAtIndex(index)
    except Exception:
        try:
            return acc[index]
        except Exception:
            return None

def iter_children(acc):
    count = child_count(acc)
    for i in range(count):
        child = child_at(acc, i)
        if child is not None:
            yield child

def get_bounds(acc):
    try:
        component = acc.queryComponent()
    except Exception:
        return None
    try:
        ext = component.getExtents(pyatspi.DESKTOP_COORDS)
    except Exception:
        return None
    if ext is None or len(ext) < 4:
        return None
    try:
        return {
            'x': int(round(float(ext[0]))),
            'y': int(round(float(ext[1]))),
            'width': int(round(float(ext[2]))),
            'height': int(round(float(ext[3]))),
        }
    except Exception:
        return None

def get_value(acc, role):
    try:
        value_iface = acc.queryValue()
        value = prop(value_iface, ['currentValue', 'getCurrentValue'], None)
        if value is not None:
            return str(value)[:200]
    except Exception:
        pass
    if role == 'Edit':
        try:
            text_iface = acc.queryText()
            count = prop(text_iface, ['characterCount', 'getCharacterCount'], 0)
            if count and int(count) > 0 and hasattr(text_iface, 'getText'):
                text = text_iface.getText(0, int(count))
                if text:
                    return str(text)[:200]
        except Exception:
            pass
    return ''

def get_attributes_id(acc):
    try:
        attrs = acc.getAttributes()
    except Exception:
        return ''
    if not attrs:
        return ''
    if isinstance(attrs, dict):
        for key in ('automation-id', 'automationId', 'id', 'html-id'):
            value = attrs.get(key)
            if value:
                return str(value)[:120]
        return ''
    if isinstance(attrs, (list, tuple)):
        for item in attrs:
            text = str(item)
            if ':' in text:
                key, value = text.split(':', 1)
                if key.strip().lower() in ('automation-id', 'automationid', 'id', 'html-id') and value:
                    return value[:120]
    return ''

def get_pid(acc):
    value = prop(acc, ['get_process_id', 'getProcessId', 'processId', 'process_id'], None)
    try:
        return int(value) if value is not None else 0
    except Exception:
        return 0

def map_role(raw):
    role = (raw or '').strip().lower()
    if role in ROLE_MAP:
        return ROLE_MAP[role]
    if role == '':
        return ''
    return ''.join(part.capitalize() for part in role.split())

def find_active_window(desktop):
    apps = list(iter_children(desktop))
    for app in apps:
        for window in iter_children(app):
            if has_state(get_state_set(window), 'STATE_ACTIVE'):
                return window
    for app in apps:
        states = get_state_set(app)
        if has_state(states, 'STATE_ACTIVE') or has_state(states, 'STATE_FOCUSED'):
            windows = list(iter_children(app))
            if windows:
                return windows[0]
    for app in apps:
        windows = list(iter_children(app))
        if windows:
            return windows[0]
    return None

def window_for_point(desktop, x, y):
    element = None
    try:
        component = desktop.queryComponent()
        element = component.getAccessibleAtPoint(int(x), int(y), pyatspi.DESKTOP_COORDS)
    except Exception:
        element = None
    if element is None:
        try:
            element = desktop.getAccessibleAtPoint(int(x), int(y), pyatspi.DESKTOP_COORDS)
        except Exception:
            element = None
    if element is None:
        return None
    node = element
    for _ in range(64):
        parent = prop(node, ['parent', 'getParent'], None)
        if parent is None:
            break
        parent_role = get_role_raw(parent).strip().lower()
        if parent_role in ('application', 'desktop frame', 'desktop'):
            break
        node = parent
    return node

def path_from_desktop(acc):
    indices = []
    node = acc
    for _ in range(128):
        parent = prop(node, ['parent', 'getParent'], None)
        if parent is None:
            break
        try:
            idx = node.getIndexInParent()
        except Exception:
            try:
                idx = node.indexInParent
            except Exception:
                return None
        if idx is None:
            return None
        indices.insert(0, int(idx))
        node = parent
    return indices


def collect(root, max_depth, max_nodes, include_offscreen, root_prefix):
    nodes = []
    state = {'truncated': False}

    def walk(acc, depth, rel_path):
        if acc is None:
            return
        if len(nodes) >= max_nodes:
            state['truncated'] = True
            return
        bounds = get_bounds(acc)
        visible = bounds is not None and bounds['width'] > 0 and bounds['height'] > 0
        if include_offscreen or visible:
            role_raw = get_role_raw(acc)
            role = map_role(role_raw)
            name = get_name(acc) or get_description(acc)
            value = get_value(acc, role)
            if not name and role == 'Text':
                name = value
            states = get_state_set(acc)
            enabled = True if states is None else has_state(states, 'STATE_ENABLED')
            node = {
                'depth': depth,
                'role': role,
                'name': name,
                'enabled': bool(enabled),
                'path': list(root_prefix) + list(rel_path),
            }
            automation_id = get_attributes_id(acc)
            if automation_id:
                node['automationId'] = automation_id
            if value:
                node['value'] = value
            if bounds is not None:
                node['bounds'] = bounds
            if has_state(states, 'STATE_FOCUSED'):
                node['focused'] = True
            nodes.append(node)
        if depth >= max_depth:
            return
        for idx, child in enumerate(iter_children(acc)):
            if len(nodes) >= max_nodes:
                state['truncated'] = True
                break
            walk(child, depth + 1, rel_path + [idx])

    walk(root, 0, [])
    return nodes, state['truncated']

def do_action(el, action, value):
    if action == 'focus':
        try:
            component = el.queryComponent()
            component.grabFocus()
            return True
        except Exception:
            pass
    if action == 'set_value':
        try:
            value_iface = el.queryValue()
            try:
                value_iface.setCurrentValue(float(value))
                return True
            except Exception:
                pass
        except Exception:
            pass
        try:
            editable = el.queryEditableText()
            editable.setTextContents(str(value))
            return True
        except Exception:
            return False
    preferred = {
        'invoke': ['click', 'press', 'activate'],
        'toggle': ['toggle', 'click', 'press'],
        'select': ['click', 'select', 'press'],
        'expand': ['expand', 'click', 'press'],
        'collapse': ['collapse', 'click', 'press'],
        'scroll_into_view': ['scroll', 'show', 'press'],
    }.get(action, ['click', 'press'])
    try:
        action_iface = el.queryAction()
        count = prop(action_iface, ['nActions', 'getNActions'], 0)
        try:
            count = int(count)
        except Exception:
            count = 0
        names = []
        for i in range(count):
            try:
                names.append(str(action_iface.getName(i)))
            except Exception:
                names.append('')
        chosen = -1
        for wanted in preferred:
            for i, name in enumerate(names):
                if wanted in name.lower():
                    chosen = i
                    break
            if chosen >= 0:
                break
        if chosen < 0 and count > 0:
            chosen = 0
        if chosen < 0:
            return False
        action_iface.doAction(chosen)
        return True
    except Exception:
        return False

def run_action(argv):
    if len(argv) < 2:
        sys.stderr.write('usage: a11y-action pathCsv action [value] [expectedRole]\n')
        return 2
    path_csv = argv[0]
    action = argv[1]
    value = argv[2] if len(argv) > 2 else ''
    expected_role = argv[3] if len(argv) > 3 else ''
    try:
        desktop = pyatspi.Registry.getDesktop(0)
    except Exception as exc:
        sys.stderr.write('atspi-failed: ' + str(exc) + '\n')
        return 3
    if desktop is None:
        sys.stderr.write('atspi-failed: desktop is None\n')
        return 3
    el = desktop
    try:
        if path_csv:
            for part in path_csv.split(','):
                if part == '':
                    continue
                el = child_at(el, int(part))
                if el is None:
                    sys.stderr.write('element path no longer exists\n')
                    return 2
    except Exception:
        sys.stderr.write('element path no longer exists\n')
        return 2
    if el is None:
        sys.stderr.write('element path no longer exists\n')
        return 2
    if expected_role:
        actual_role = map_role(get_role_raw(el))
        if actual_role and actual_role != expected_role:
            sys.stderr.write('element role changed since snapshot\n')
            return 2
    ok = do_action(el, action, value)
    sys.stdout.write(json.dumps({'ok': bool(ok), 'error': '' if ok else 'pattern-unsupported'}) + '\n')
    sys.stdout.flush()
    return 0

def main():
    if len(sys.argv) < 2:
        sys.stderr.write('usage: a11y-tree ... | a11y-action ...\n')
        return 2
    if sys.argv[1] == 'a11y-action':
        return run_action(sys.argv[2:])
    if len(sys.argv) < 8:
        sys.stderr.write('usage: a11y-tree mode x y maxDepth maxNodes includeOffscreen\n')
        return 2
    mode = sys.argv[2]
    x = float(sys.argv[3])
    y = float(sys.argv[4])
    max_depth = int(sys.argv[5])
    max_nodes = int(sys.argv[6])
    include_offscreen = sys.argv[7] == '1'
    try:
        desktop = pyatspi.Registry.getDesktop(0)
    except Exception as exc:
        sys.stderr.write('atspi-failed: ' + str(exc) + '\n')
        return 3
    if desktop is None:
        sys.stderr.write('atspi-failed: desktop is None\n')
        return 3
    apps = list(iter_children(desktop))
    if len(apps) == 0:
        sys.stderr.write('no-bus-apps\n')
        return 3
    root = None
    if mode == 'point':
        root = window_for_point(desktop, x, y)
        if root is None:
            sys.stderr.write('no-window\n')
            return 2
    else:
        root = find_active_window(desktop)
        if root is None:
            sys.stderr.write('no-window\n')
            return 2
    root_prefix = path_from_desktop(root)
    if root_prefix is None:
        root_prefix = []
    nodes, truncated = collect(root, max_depth, max_nodes, include_offscreen, root_prefix)
    title = get_name(root)
    class_name = map_role(get_role_raw(root))
    if not title:
        parent = prop(root, ['parent', 'getParent'], None)
        if parent is not None:
            title = get_name(parent)
    bounds = get_bounds(root) or {'x': 0, 'y': 0, 'width': 0, 'height': 0}
    result = {
        'window': {
            'title': title,
            'className': class_name,
            'pid': get_pid(root),
            'bounds': bounds,
        },
        'nodes': nodes,
        'truncated': truncated,
    }
    sys.stdout.write(json.dumps(result, ensure_ascii=False) + '\n')
    sys.stdout.flush()
    return 0

if __name__ == '__main__':
    try:
        sys.exit(main())
    except Exception as exc:
        sys.stderr.write('atspi-failed: ' + str(exc) + '\n')
        sys.exit(3)
`

async function linuxCaptureTree(options) {
  writeFileSync(LINUX_SCRIPT_PATH, LINUX_HELPER_SOURCE, 'utf8')
  const argv = buildLinuxA11yArgs(options)
  let stdout
  try {
    const result = await execFileAsync('python3', [LINUX_SCRIPT_PATH, ...argv], {
      timeout: LINUX_TIMEOUT_MS,
      maxBuffer: 8 * 1024 * 1024,
      encoding: 'utf8',
    })
    stdout = result.stdout
  } catch (error) {
    if (error?.code === 'ENOENT') {
      throw new Error(`vp_a11y_tree: 未找到 python3；${LINUX_DEP_HINT}`)
    }
    const stderr = error?.stderr === undefined
      ? ''
      : (typeof error.stderr === 'string' ? error.stderr : error.stderr.toString('utf8')).trim()
    if (/no-pyatspi/.test(stderr)) {
      throw new Error(`vp_a11y_tree: 缺少 pyatspi 模块；${LINUX_DEP_HINT}`)
    }
    if (/no-bus-apps/.test(stderr)) {
      throw new Error(
        'vp_a11y_tree: AT-SPI 无障碍总线没有返回任何应用；请确认 at-spi2-core 正在运行且桌面已启用辅助功能' +
        '（org.a11y.Status.IsEnabled=true，X11 会话）',
      )
    }
    if (/no-window/.test(stderr)) {
      throw new Error('vp_a11y_tree: 目标坐标下没有找到可见窗口（Linux AT-SPI 只读取屏幕上存在的窗口）')
    }
    if (error?.killed === true) {
      throw new Error(`vp_a11y_tree: Linux 无障碍树读取超时（${LINUX_TIMEOUT_MS}ms）`)
    }
    throw new Error(
      `vp_a11y_tree: Linux 无障碍树读取失败${stderr === '' ? `：${error?.message ?? String(error)}` : `：${stderr}`}`,
    )
  }
  const parsed = parseLinuxA11yOutput(stdout)
  const { result, locators } = normalizeA11ySnapshot(parsed, { platform: 'linux', options, scaleFactor: 1 })
  return {
    result,
    snapshot: {
      platform: 'linux',
      source: options.mode,
      options,
      scaleFactor: 1,
      window: result.window,
      nodes: result.nodes,
      locators,
    },
  }
}

async function winCaptureTree(options) {
  // 每次写入最新脚本：同一版本号下修 bug 时，不会因为 tmpdir 里残留旧脚本而继续踩坑。
  writeFileSync(HELPER_SCRIPT_PATH, HELPER_SCRIPT, 'utf8')
  const argv = [
    '-NoProfile',
    '-NonInteractive',
    '-ExecutionPolicy', 'Bypass',
    '-File', HELPER_SCRIPT_PATH,
    '-Mode', options.mode,
    '-X', String(options.point?.x ?? 0),
    '-Y', String(options.point?.y ?? 0),
    '-MaxDepth', String(options.maxDepth),
    '-MaxNodes', String(options.maxNodes),
    '-IncludeOffscreen', options.includeOffscreen ? '1' : '0',
  ]
  let stdout
  try {
    const result = await execFileAsync('powershell.exe', argv, {
      timeout: 20000,
      maxBuffer: 8 * 1024 * 1024,
      windowsHide: true,
      encoding: 'utf8',
    })
    stdout = result.stdout
  } catch (error) {
    const stderr = error?.stderr === undefined
      ? ''
      : (typeof error.stderr === 'string' ? error.stderr : error.stderr.toString('utf8')).trim()
    if (error?.killed === true) throw new Error('vp_a11y_tree: 无障碍树读取超时（20000ms）')
    throw new Error(`vp_a11y_tree: 无障碍树读取失败${stderr === '' ? `：${error?.message ?? String(error)}` : `：${stderr}`}`)
  }
  const parsed = parseHelperOutput(stdout)
  const nodes = Array.isArray(parsed.nodes) ? parsed.nodes : []
  const rawLocators = parsed.locators !== null && typeof parsed.locators === 'object' ? parsed.locators : {}
  const locators = {}
  for (const node of nodes) {
    const loc = rawLocators[node.ref] !== null && typeof rawLocators[node.ref] === 'object' ? rawLocators[node.ref] : {}
    locators[node.ref] = {
      path: Array.isArray(loc.path) ? loc.path.map((v) => Number(v)).filter((v) => Number.isInteger(v)) : [],
      runtimeId: Array.isArray(loc.runtimeId) ? loc.runtimeId.map((v) => Number(v)).filter((v) => Number.isInteger(v)) : [],
      role: String(node.role ?? ''),
      name: String(node.name ?? ''),
    }
  }
  const result = {
    platform: 'win32',
    source: options.mode,
    window: parsed.window,
    nodeCount: nodes.length,
    truncated: parsed.truncated === true,
    nodes,
  }
  return {
    result,
    snapshot: {
      platform: 'win32',
      source: options.mode,
      options,
      scaleFactor: undefined,
      window: parsed.window,
      nodes,
      locators,
    },
  }
}

/** 抓取一份无障碍快照（不分配 snapshotId，不写 store）。 */
export async function captureA11ySnapshot(options, { scaleFactor } = {}) {
  if (process.platform === 'darwin') {
    const sf = scaleFactor ?? await readMacScaleFactor()
    return await macCaptureTree(options, sf)
  }
  if (process.platform === 'linux') {
    return await linuxCaptureTree(options)
  }
  if (process.platform !== 'win32') {
    throw new Error(
      `vp_a11y_tree: 无障碍树目前仅支持 Windows、macOS 与 Linux（当前平台 ${process.platform}），` +
      '不会返回空树冒充成功',
    )
  }
  return await winCaptureTree(options)
}

/**
 * 读取无障碍树。Windows 走 UI Automation，macOS 走 AXUIElement，Linux 走 AT-SPI；
 * 返回的 snapshotId 可供 vp_a11y_action / vp_a11y_diff / vp_wait_a11y_change 使用。
 */
export async function a11yTreeAction(args = {}) {
  const options = validateOptions(args)
  const { result, snapshot } = await captureA11ySnapshot(options)
  const snapshotId = saveA11ySnapshot(snapshot)
  return { ...result, snapshotId }
}

// ============================================================================
// 无障碍动作（原生 Pattern / AX Action / AT-SPI Action）
// ============================================================================

const A11Y_ACT_SCRIPT_PATH = join(tmpdir(), `vision-pilot-a11y-act-windows-${HELPER_VERSION}.ps1`)

const A11Y_ACT_SCRIPT = String.raw`param(
  [long]$Hwnd,
  [string]$Path = '',
  [string]$RuntimeId = '',
  [string]$Action,
  [string]$Value = ''
)
$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch {}
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
function Reply($obj) {
  [Console]::Out.WriteLine(($obj | ConvertTo-Json -Compress))
  [Console]::Out.Flush()
}
try {
  $root = [System.Windows.Automation.AutomationElement]::FromHandle([IntPtr]$Hwnd)
  if ($null -eq $root) { throw 'window no longer exists' }
  $walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
  $el = $root
  if ($Path -ne '') {
    foreach ($part in ($Path -split ',')) {
      if ($part -eq '') { continue }
      $idx = [int]$part
      $child = $walker.GetFirstChild($el)
      for ($i = 0; $i -lt $idx -and $null -ne $child; $i++) { $child = $walker.GetNextSibling($child) }
      if ($null -eq $child) { throw 'element path no longer exists' }
      $el = $child
    }
  }
  if ($RuntimeId -ne '') {
    try {
      $expected = @($RuntimeId -split ',' | Where-Object { $_ -ne '' } | ForEach-Object { [int]$_ })
      $actual = @($el.GetRuntimeId())
      if ($actual.Length -ne $expected.Length) { throw 'mismatch' }
      for ($i = 0; $i -lt $actual.Length; $i++) { if ([int]$actual[$i] -ne $expected[$i]) { throw 'mismatch' } }
    } catch { throw 'element changed since snapshot' }
  }
  switch ($Action) {
    'invoke' {
      $p = $null
      if ($el.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$p)) { $p.Invoke() } else { throw 'pattern-unsupported' }
    }
    'set_value' {
      $p = $null
      if ($el.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$p)) {
        if ($p.Current.IsReadOnly) { throw 'element value is read-only' }
        $p.SetValue($Value)
      } else { throw 'pattern-unsupported' }
    }
    'toggle' {
      $p = $null
      if ($el.TryGetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern, [ref]$p)) { $p.Toggle() } else { throw 'pattern-unsupported' }
    }
    'expand' {
      $p = $null
      if ($el.TryGetCurrentPattern([System.Windows.Automation.ExpandCollapsePattern]::Pattern, [ref]$p)) { $p.Expand() } else { throw 'pattern-unsupported' }
    }
    'collapse' {
      $p = $null
      if ($el.TryGetCurrentPattern([System.Windows.Automation.ExpandCollapsePattern]::Pattern, [ref]$p)) { $p.Collapse() } else { throw 'pattern-unsupported' }
    }
    'select' {
      $p = $null
      if ($el.TryGetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern, [ref]$p)) { $p.Select() } else { throw 'pattern-unsupported' }
    }
    'focus' { $el.SetFocus() }
    'scroll_into_view' {
      $p = $null
      if ($el.TryGetCurrentPattern([System.Windows.Automation.ScrollItemPattern]::Pattern, [ref]$p)) { $p.ScrollIntoView() } else { throw 'pattern-unsupported' }
    }
    default { throw "unknown action: $Action" }
  }
  Reply @{ ok = $true }
} catch {
  Reply @{ ok = $false; error = $_.Exception.Message }
}
`

function parseActionResponse(stdout, label) {
  const lines = String(stdout ?? '').split('\n').map((s) => s.trim()).filter((s) => s !== '')
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const parsed = JSON.parse(lines[i])
      if (parsed !== null && typeof parsed === 'object' && typeof parsed.ok === 'boolean') return parsed
    } catch {
      // continue
    }
  }
  throw new Error(`${label}返回了无法解析的结果`)
}

/**
 * 用原生无障碍接口执行一次动作。返回 { ok, error? }；
 * 元素失效/模式不支持都走 ok:false，由上层决定是否回退虚拟鼠标。
 */
export async function performA11yNativeAction({ snapshot, locator, action, value = '' }) {
  if (snapshot === null || typeof snapshot !== 'object') throw new Error('performA11yNativeAction: 缺少快照')
  if (locator === null || typeof locator !== 'object') throw new Error('performA11yNativeAction: 缺少定位信息')
  if (snapshot.platform === 'win32') {
    writeFileSync(A11Y_ACT_SCRIPT_PATH, A11Y_ACT_SCRIPT, 'utf8')
    const argv = [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
      '-File', A11Y_ACT_SCRIPT_PATH,
      '-Hwnd', String(snapshot.window?.hwnd ?? 0),
      '-Path', (locator.path ?? []).join(','),
      '-RuntimeId', (locator.runtimeId ?? []).join(','),
      '-Action', action,
      '-Value', String(value ?? ''),
    ]
    try {
      const result = await execFileAsync('powershell.exe', argv, {
        timeout: 20000, maxBuffer: 4 * 1024 * 1024, windowsHide: true, encoding: 'utf8',
      })
      return parseActionResponse(result.stdout, 'Windows 无障碍操作助手')
    } catch (error) {
      const stderr = error?.stderr === undefined
        ? ''
        : (typeof error.stderr === 'string' ? error.stderr : error.stderr.toString('utf8')).trim()
      return { ok: false, error: stderr === '' ? (error?.message ?? String(error)) : stderr }
    }
  }
  if (snapshot.platform === 'darwin') {
    const binary = await ensureMacA11yBinary()
    const argv = [
      'a11y-action',
      String(locator.pid ?? 0),
      String(locator.windowIndex ?? -1),
      (locator.path ?? []).join(','),
      action,
      String(value ?? ''),
    ]
    try {
      const result = await execFileAsync(binary, argv, { timeout: 15000, maxBuffer: 4 * 1024 * 1024 })
      const stdout = typeof result.stdout === 'string' ? result.stdout : result.stdout.toString('utf8')
      return parseActionResponse(stdout, 'macOS 无障碍操作助手')
    } catch (error) {
      const stderr = error?.stderr === undefined
        ? ''
        : (typeof error.stderr === 'string' ? error.stderr : error.stderr.toString('utf8')).trim()
      if (/not-trusted/i.test(stderr)) return { ok: false, error: MAC_TRUST_HINT }
      return { ok: false, error: stderr === '' ? (error?.message ?? String(error)) : stderr }
    }
  }
  if (snapshot.platform === 'linux') {
    writeFileSync(LINUX_SCRIPT_PATH, LINUX_HELPER_SOURCE, 'utf8')
    const argv = [
      LINUX_SCRIPT_PATH,
      'a11y-action',
      (locator.path ?? []).join(','),
      action,
      String(value ?? ''),
      String(locator.role ?? ''),
    ]
    try {
      const result = await execFileAsync('python3', argv, { timeout: 20000, maxBuffer: 4 * 1024 * 1024, encoding: 'utf8' })
      return parseActionResponse(result.stdout, 'Linux 无障碍操作助手')
    } catch (error) {
      const stderr = error?.stderr === undefined
        ? ''
        : (typeof error.stderr === 'string' ? error.stderr : error.stderr.toString('utf8')).trim()
      return { ok: false, error: stderr === '' ? (error?.message ?? String(error)) : stderr }
    }
  }
  return { ok: false, error: '不支持的无障碍平台' }
}
