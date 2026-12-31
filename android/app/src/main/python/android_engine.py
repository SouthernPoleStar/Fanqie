# -*- coding: utf-8 -*-
"""
Android 端 App 签名引擎适配层。

原样复用 engine/fanqie_all.py（Apache-2.0）：设备注册、密钥协商、
x-gorgon/x-helios/x-medusa 签名、正文 AES 解密全部由它完成。
本模块只负责：
  1. 把工作目录/设备池指向应用私有目录（APK 内不可写）
  2. 配置 Android 系统 CA 证书给 urllib/ssl
  3. 把 fanqie_all 的函数包装成 Kotlin 可调用的 JSON 接口
"""

import json
import os
import ssl
import threading
import traceback

import fanqie_all as F

_lock = threading.RLock()
_pool = None
_data_dir = ""
_init_error = ""


def _configure_ca(ca_file):
    """优先使用 Chaquopy 自带的 Mozilla CA bundle；若不可用，再退回
    Android 系统证书目录 /system/etc/security/cacerts。"""
    try:
        ctx = ssl.create_default_context()
        if ctx.cert_store_stats().get("x509", 0) > 0:
            F.CTX = ctx
            F.REG_CTX = ssl.create_default_context()
            return "chaquopy-bundle"
    except Exception:
        pass
    if ca_file and os.path.isfile(ca_file):
        try:
            F.CTX = ssl.create_default_context(cafile=ca_file)
            F.REG_CTX = ssl.create_default_context(cafile=ca_file)
            return "cafile"
        except Exception:
            pass
    ca_dir = "/system/etc/security/cacerts"
    if os.path.isdir(ca_dir):
        try:
            F.CTX = ssl.create_default_context(capath=ca_dir)
            F.REG_CTX = ssl.create_default_context(capath=ca_dir)
            return "capath"
        except Exception:
            pass
    return "default"


def init(data_dir, ca_file="", autoregister=False):
    """初始化设备池；设备注册延迟到首次请求，避免拖慢 App 启动。"""
    global _pool, _data_dir, _init_error
    with _lock:
        _data_dir = os.path.join(str(data_dir), "engine")
        try:
            os.makedirs(_data_dir, exist_ok=True)
        except Exception as e:
            _init_error = str(e)
            return json.dumps({"ready": False, "devices": 0, "error": _init_error})

        F.QUIET = True
        F.FRESH_ON_EACH_RUN = False
        F.WORK_DIR = _data_dir
        F.PROFILE = os.path.join(_data_dir, "profile.json")
        F.POOL_PATH = os.path.join(_data_dir, "devices.json")
        F.STORE_DIR = os.path.join(_data_dir, "store")
        F.OUTPUT_DIR = os.path.join(_data_dir, "exports")
        ca_mode = _configure_ca(ca_file)

        try:
            _pool = F.DevicePool(F.POOL_PATH)
            if autoregister:
                _pool.ensure(1)
        except Exception as e:
            _init_error = "%s: %s" % (type(e).__name__, e)
        return json.dumps({
            "ready": _pool is not None,
            "devices": len(_pool.devices) if _pool else 0,
            "ca": ca_mode,
            "error": _init_error,
        })


def _ensure_pool():
    global _pool
    if _pool is None:
        if not _data_dir:
            raise RuntimeError("engine not initialized")
        init(os.path.dirname(_data_dir))
    if _pool is None:
        raise RuntimeError(_init_error or "device pool unavailable")
    return _pool


def status():
    with _lock:
        try:
            p = _ensure_pool()
            return json.dumps({
                "ok": True,
                "devices": len(p.devices),
                "available": sum(1 for d in p.devices if d.available()),
                "error": _init_error,
            })
        except Exception as e:
            return json.dumps({"ok": False, "error": str(e)})


def chapter(book_id, item_id):
    """App 接口正文加速：签名请求 + 密钥协商 + 正文解密，返回纯文本。"""
    with _lock:
        try:
            p = _ensure_pool()
            title, text, dev = F.fetch_one(p, str(book_id), str(item_id))
            return json.dumps({
                "ok": True,
                "title": title or "",
                "text": text or "",
                "device": dev.label() if dev else "",
            }, ensure_ascii=False)
        except Exception as e:
            return json.dumps({
                "ok": False,
                "error": "%s: %s" % (type(e).__name__, e),
                "detail": traceback.format_exc(limit=2)[-500:],
            }, ensure_ascii=False)


def signed(path, params_json, body, headers_json):
    """通用 App 签名请求（漫画详情、漫画图片等接口共用）。"""
    with _lock:
        try:
            p = _ensure_pool()
            dev = p.acquire()
            if dev is None:
                p.ensure(1)
                dev = p.acquire()
            if dev is None:
                raise RuntimeError("no available device")

            pairs = F.device_pairs(dev.profile())
            params = json.loads(params_json or "{}")
            for k, v in params.items():
                pairs.append((str(k), str(v)))

            if body is None or body == "":
                payload = None
            elif isinstance(body, (bytes, bytearray)):
                payload = bytes(body)
            else:
                payload = str(body).encode("utf-8")

            extra = json.loads(headers_json or "{}")
            status_code, raw = F._send(
                str(path), pairs, dev.profile(), body=payload,
                debug=False, extra_headers=extra,
            )
            text = raw.decode("utf-8", "replace") if isinstance(raw, bytes) else str(raw)
            try:
                data = json.loads(text)
            except Exception:
                data = None
            return json.dumps({
                "ok": True,
                "status": status_code,
                "data": data,
                "raw": text[:2000],
            }, ensure_ascii=False)
        except Exception as e:
            return json.dumps({
                "ok": False,
                "error": "%s: %s" % (type(e).__name__, e),
                "detail": traceback.format_exc(limit=2)[-500:],
            }, ensure_ascii=False)
