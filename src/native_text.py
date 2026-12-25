"""Call the bundled Rust text kernel inside the existing sandboxed worker."""
import ctypes
from contextlib import contextmanager
from functools import lru_cache
import os
from pathlib import Path
import sys

from worker_common import MAX_BYTES


class Edit(ctypes.Structure):
    _fields_ = [("old", ctypes.c_char_p), ("old_len", ctypes.c_size_t),
                ("new", ctypes.c_char_p), ("new_len", ctypes.c_size_t),
                ("count", ctypes.c_size_t)]


class Output(ctypes.Structure):
    _fields_ = [("data", ctypes.c_void_p), ("len", ctypes.c_size_t)]


@lru_cache(maxsize=1)
def load_library():
    name = None
    if sys.platform == "darwin":
        name = {"x86_64": "guard-text-x64.dylib", "arm64": "guard-text-arm64.dylib"}.get(os.uname().machine)
    elif sys.platform == "win32":
        import sysconfig
        name = {"win-amd64": "guard-text-x64.dll", "win-arm64": "guard-text-arm64.dll"}.get(sysconfig.get_platform())
    if name is None:
        return None
    try:
        library = ctypes.CDLL(str(Path(__file__).resolve().parent / "native" / name))
        library.guard_text_replace_v1.argtypes = [
            ctypes.c_char_p, ctypes.c_size_t, ctypes.POINTER(Edit), ctypes.c_size_t,
            ctypes.c_uint8, ctypes.POINTER(Output),
        ]
        library.guard_text_replace_v1.restype = ctypes.c_int32
        library.guard_text_free_v1.argtypes = [ctypes.c_void_p, ctypes.c_size_t]
        library.guard_text_free_v1.restype = None
        return library
    except (OSError, AttributeError):
        return None


@contextmanager
def replace(raw, edits, *, validate=False):
    """Borrow the result through the with-block. None selects the Python fallback."""
    if not isinstance(edits, list) or not 1 <= len(edits) <= 100:
        yield None
        return
    encoded = []
    for edit in edits:
        if not isinstance(edit, dict):
            yield None
            return
        old, new, count = edit.get("oldText"), edit.get("newText"), edit.get("count")
        if not (isinstance(old, str) and old and isinstance(new, str) and type(count) is int and 0 < count <= MAX_BYTES):
            yield None
            return
        try:
            old, new = old.encode("utf-8"), new.encode("utf-8")
        except UnicodeEncodeError:
            yield None  # Python retains the original code-point behavior.
            return
        encoded.append(Edit(old, len(old), new, len(new), count))
    library = load_library()
    if library is None:
        yield None
        return

    rules = (Edit * len(encoded))(*encoded)
    output = Output()
    result = library.guard_text_replace_v1(raw, len(raw), rules, len(rules), validate, ctypes.byref(output))
    if result == 1:
        raise ValueError("匹配数量不符，未修改文件")
    if result == 2:
        yield None
        return
    if result == 3:
        raise ValueError("输出超过 64 MiB 限制")
    if result != 0:
        raise ValueError("文本替换未完成，未修改文件")
    if output.data is None:
        yield raw
        return
    try:
        view = memoryview((ctypes.c_ubyte * output.len).from_address(output.data)).cast("B")
        try:
            yield view
        finally:
            view.release()
    finally:
        library.guard_text_free_v1(output.data, output.len)
