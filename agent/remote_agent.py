"""Peek 远程控制注入服务(被控端,ToDesk 式)。

主播浏览器收到控制事件后转发到这里(仅监听 127.0.0.1,公网不可达),
agent 用 pynput 注入系统级鼠标/键盘,可控制本机任意软件。

启动:start-agent.bat 或
  python remote_agent.py            # 正常注入
  python remote_agent.py --dry-run  # 只打印事件不注入(自动化测试用)

依赖:fastapi uvicorn pynput(见 requirements.txt)
"""

import argparse
import ctypes
import subprocess
import sys
import time

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel

from pynput.keyboard import Controller as KbController, Key, KeyCode
from pynput.mouse import Button, Controller as MouseController

app = FastAPI(title="Peek remote-control agent")
app.add_middleware(
    CORSMiddleware, allow_origins=["*"], allow_methods=["*"], allow_headers=["*"]
)

ARGS = None
mouse = MouseController()
kb = KbController()


def _enable_dpi_awareness():
    """Windows 高分屏:让进程用物理像素坐标,与浏览器抓屏分辨率一致。"""
    if sys.platform != "win32":
        return
    try:
        ctypes.windll.shcore.SetProcessDpiAwareness(2)
    except Exception:
        try:
            ctypes.windll.user32.SetProcessDPIAware()
        except Exception:
            pass


_enable_dpi_awareness()


def _primary_screen():
    if sys.platform == "win32":
        return (
            int(ctypes.windll.user32.GetSystemMetrics(0)),
            int(ctypes.windll.user32.GetSystemMetrics(1)),
        )
    try:
        import tkinter

        root = tkinter.Tk()
        w, h = root.winfo_screenwidth(), root.winfo_screenheight()
        root.destroy()
        return w, h
    except Exception:
        return 1920, 1080


SCREEN_W, SCREEN_H = _primary_screen()

# JS KeyboardEvent.code → pynput key
_SPECIAL = {
    "Enter": Key.enter, "Backspace": Key.backspace, "Delete": Key.delete,
    "Escape": Key.esc, "Tab": Key.tab, "Space": Key.space,
    "ArrowUp": Key.up, "ArrowDown": Key.down, "ArrowLeft": Key.left, "ArrowRight": Key.right,
    "Home": Key.home, "End": Key.end, "PageUp": Key.page_up, "PageDown": Key.page_down,
    "Insert": Key.insert, "CapsLock": Key.caps_lock, "ScrollLock": Key.scroll_lock,
    "ShiftLeft": Key.shift, "ShiftRight": Key.shift, "ControlLeft": Key.ctrl,
    "ControlRight": Key.ctrl, "AltLeft": Key.alt, "AltRight": Key.alt,
    "MetaLeft": Key.cmd, "MetaRight": Key.cmd, "ContextMenu": Key.menu,
    "PrintScreen": Key.print_screen,
}
for _i in range(1, 13):
    _SPECIAL[f"F{_i}"] = getattr(Key, f"f{_i}")

_CHARMAP = {
    "Minus": "-", "Equal": "=", "BracketLeft": "[", "BracketRight": "]",
    "Semicolon": ";", "Quote": "'", "Backquote": "`", "Comma": ",",
    "Period": ".", "Slash": "/", "Backslash": "\\", "IntlBackslash": "\\",
}

_BUTTONS = {0: Button.left, 1: Button.middle, 2: Button.right}


def js_code_to_key(code: str):
    if not code:
        return None
    if code in _SPECIAL:
        return _SPECIAL[code]
    if code in _CHARMAP:
        return KeyCode.from_char(_CHARMAP[code])
    if code.startswith("Key") and len(code) == 4 and code[3].isalpha():
        return KeyCode.from_char(code[3].lower())
    if code.startswith("Digit") and len(code) == 6 and code[5].isdigit():
        return KeyCode.from_char(code[5])
    if code.startswith("Numpad") and len(code) == 7 and code[6].isdigit():
        return KeyCode.from_vk(0x60 + int(code[6]))
    return None


class InjectBody(BaseModel):
    events: list = []
    streamW: int = 0
    streamH: int = 0


@app.get("/health")
def health():
    return {"ok": True, "dry_run": bool(ARGS and ARGS.dry_run), "screen": [SCREEN_W, SCREEN_H]}


@app.post("/inject")
def inject(body: InjectBody):
    n = 0
    for ev in body.events:
        _dispatch(ev, body.streamW, body.streamH)
        n += 1
    return {"ok": True, "applied": n}


def _set_clipboard_windows(text: str):
    """clip.exe 接受 UTF-16LE stdin,零依赖写入剪贴板。"""
    subprocess.run(["clip"], input=text.encode("utf-16-le"), check=False)


def _paste_text(text: str):
    """写入被控端剪贴板并注入 Ctrl+V。"""
    text = text[:131072]  # 防御性上限 128KB
    if sys.platform == "win32":
        _set_clipboard_windows(text)
        time.sleep(0.05)
        kb.press(Key.ctrl)
        kb.press("v")
        time.sleep(0.05)
        kb.release("v")
        kb.release(Key.ctrl)
    # 非 Windows V1 暂不支持 paste(见 README 已知边界)


def _to_screen(x, y, sw, sh):
    """流像素 → 物理屏幕像素(等比缩放 + clamp)。"""
    if not sw or not sh:
        return (int(x), int(y))
    sx = max(0, min(SCREEN_W - 1, round(x * SCREEN_W / sw)))
    sy = max(0, min(SCREEN_H - 1, round(y * SCREEN_H / sh)))
    return (sx, sy)


def _dispatch(ev: dict, stream_w: int, stream_h: int):
    et = ev.get("type")
    pos = None
    if et in ("move", "down", "up", "wheel"):
        pos = _to_screen(ev.get("x", 0), ev.get("y", 0), stream_w, stream_h)

    if ARGS and ARGS.dry_run:
        preview = f" text={ev.get('text', '')!r}" if et == "paste" else ""
        print(f"[agent] {ev} -> screen={pos}{preview}", flush=True)
        return

    if et == "paste":
        _paste_text(str(ev.get("text", "")))
    elif et == "move" and pos:
        mouse.position = pos
    elif et == "down":
        if pos:
            mouse.position = pos
        mouse.press(_BUTTONS.get(int(ev.get("button", 0)), Button.left))
    elif et == "up":
        if pos:
            mouse.position = pos
        mouse.release(_BUTTONS.get(int(ev.get("button", 0)), Button.left))
    elif et == "wheel":
        if pos:
            mouse.position = pos
        # JS: deltaY>0 = 向下滚;pynput: dy>0 = 向上滚 → 取反
        mouse.scroll(int(ev.get("dx", 0)), -int(ev.get("dy", 0)))
    elif et == "keydown":
        key = js_code_to_key(ev.get("code", ""))
        if key is not None:
            kb.press(key)
    elif et == "keyup":
        key = js_code_to_key(ev.get("code", ""))
        if key is not None:
            kb.release(key)


def main():
    global ARGS
    import uvicorn

    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--port", type=int, default=8765)
    p.add_argument("--dry-run", action="store_true", help="只打印事件,不真正注入(测试用)")
    ARGS = p.parse_args()
    uvicorn.run(app, host="127.0.0.1", port=ARGS.port, log_level="warning")


if __name__ == "__main__":
    main()
