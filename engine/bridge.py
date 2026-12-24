# -*- coding: utf-8 -*-
"""
番茄阅读器的 Python 引擎桥接。

复用 Daniel4871695/- 的 fanqie_all.py（Apache-2.0）：
设备注册、密钥协商、签名、正文解密全部由它完成。
本文件只负责把 stdin 的 JSON 命令转成函数调用，把结果写回 stdout（一行一个 JSON）。
"""

import json
import os
import sys
import traceback

BASE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, BASE)

import fanqie_all as F  # noqa: E402

REAL_STDOUT = sys.stdout
try:
    REAL_STDOUT.reconfigure(encoding="utf-8")
    sys.stdin.reconfigure(encoding="utf-8")
except Exception:
    pass
sys.stdout = sys.stderr  # 引擎自己的日志全部走 stderr，避免污染协议输出


def emit(obj):
    REAL_STDOUT.write(json.dumps(obj, ensure_ascii=False) + "\n")
    REAL_STDOUT.flush()


def main():
    data_dir = sys.argv[1] if len(sys.argv) > 1 else os.path.join(BASE, "data")
    os.makedirs(data_dir, exist_ok=True)

    F.QUIET = True
    F.FRESH_ON_EACH_RUN = False
    F.POOL_PATH = os.path.join(data_dir, "devices.json")

    pool = F.DevicePool(F.POOL_PATH)
    try:
        pool.ensure(1)
    except Exception:
        pass
    emit({"ready": True, "devices": len(pool.devices)})

    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            cmd = json.loads(line)
        except Exception:
            continue

        req_id = cmd.get("id")
        op = cmd.get("op")
        try:
            if op == "chapter":
                title, text, dev = F.fetch_one(pool, str(cmd["bookId"]), str(cmd["itemId"]))
                emit({"id": req_id, "ok": True, "title": title or "", "text": text})
            elif op == "signed":
                # 通用签名请求：漫画、官方书架等 App 接口共用
                dev = pool.acquire()
                if dev is None:
                    pool.ensure(1)
                    dev = pool.acquire()
                if dev is None:
                    raise RuntimeError("no device")
                pairs = F.device_pairs(dev.profile())
                for k, v in (cmd.get("params") or {}).items():
                    pairs.append((str(k), str(v)))
                path = str(cmd["path"])
                body = cmd.get("body")
                if body is not None and not isinstance(body, (str, bytes)):
                    body = json.dumps(body, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
                elif isinstance(body, str):
                    body = body.encode("utf-8")
                extra_headers = cmd.get("headers") or {}
                status, raw = F._send(path, pairs, dev.profile(), body=body, debug=False, extra_headers=extra_headers)
                text = raw.decode("utf-8", "replace") if isinstance(raw, bytes) else str(raw)
                try:
                    data = json.loads(text)
                except Exception:
                    data = None
                emit({"id": req_id, "ok": True, "status": status, "data": data, "raw": text[:2000]})
            elif op == "ping":
                emit({"id": req_id, "ok": True, "pong": True})
            elif op == "devices":
                emit({"id": req_id, "ok": True, "count": len(pool.devices)})
            else:
                emit({"id": req_id, "ok": False, "error": "unknown op"})
        except Exception as e:
            try:
                detail = traceback.format_exc(limit=2)
            except Exception:
                detail = ""
            emit({"id": req_id, "ok": False, "error": "%s: %s" % (type(e).__name__, e), "detail": detail[-600:]})


if __name__ == "__main__":
    main()
