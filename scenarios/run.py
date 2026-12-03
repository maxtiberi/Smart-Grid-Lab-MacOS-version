#!/usr/bin/env python3
"""Scenari PCE della Smart-Grid: applica le policy, inietta il guasto, verifica e ripristina.

  python3 scenarios/run.py list
  python3 scenarios/run.py run <scenario|all> [--keep]   esegue lo scenario e lo ripulisce (--keep lascia le LSP)
  python3 scenarios/run.py reset [scenario|all]          cancella le LSP degli scenari e toglie i guasti

Parla con il backend della dashboard (DASHBOARD_URL, default http://localhost:3000), che a sua volta usa il
pce-bridge e gNMI. Solo libreria standard. Codice di uscita 0 se tutte le verifiche passano.
"""
import json
import os
import sys
import time
import urllib.error
import urllib.request

def _default_base():
    """Indirizzo della dashboard: LAB_BIND di .env (scelto da start-all.sh), altrimenti localhost."""
    bind = os.environ.get("LAB_BIND", "")
    try:
        for line in open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", ".env")):
            if line.strip().startswith("LAB_BIND") and "=" in line and not bind:
                bind = line.split("=", 1)[1].strip().strip("\"'")
    except OSError:
        pass
    return f"http://{bind}:3000" if bind and bind != "0.0.0.0" else "http://localhost:3000"


BASE = os.environ.get("DASHBOARD_URL", _default_base()).rstrip("/")
SETTLE = {"apply": 60, "fault": 120, "restore": 120}  # secondi di attesa massima per fase
OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))  # mai via proxy aziendale: è localhost


def call(method, path, body=None):
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(BASE + path, data=data, method=method, headers={"Content-Type": "application/json"})
    try:
        with OPENER.open(req, timeout=30) as r:
            return r.status, json.load(r)
    except urllib.error.HTTPError as e:
        try:
            return e.code, json.load(e)
        except Exception:
            return e.code, {"error": str(e)}
    except Exception as e:  # noqa: BLE001
        sys.exit(f"✗ dashboard non raggiungibile su {BASE}: {e}")


def need(status, body, what):
    if status >= 400 or (isinstance(body, dict) and body.get("ok") is False):
        sys.exit(f"✗ {what}: {body.get('error') or body}")
    return body


def load():
    st, d = call("GET", "/api/pce/scenarios")
    if st == 503:
        sys.exit("✗ PCE disabilitato in config.json (sezione \"pce\")")
    return need(st, d, "elenco scenari")


def show(checks, indent="    "):
    for c in checks:
        print(f"{indent}{'✓' if c['ok'] else '✗'} {c['text']}" + (f"  [{c['detail']}]" if c.get("detail") else ""))


def wait_phase(sid, phase, t0, last):
    """Controlla ogni secondo fino a che tutte le verifiche della fase passano (o scade il tempo).
    Stampa la linea temporale: ogni cambio di percorso o di stato di una LSP."""
    limit = time.time() + SETTLE[phase]
    st = None
    while time.time() < limit:
        _, st = call("GET", f"/api/pce/scenarios/{sid}/status?phase={phase}")
        for p in st.get("policies", []):
            sig = (p["state"], tuple(p["hops"]))
            if last.get(p["name"]) != sig:
                last[p["name"]] = sig
                print(f"    t={time.time() - t0:5.1f} s  {p['name']:<14} {p['state']:<7} {' → '.join(p['hops']) or '—'}")
        if st.get("allOk"):
            return st
        time.sleep(1)
    return st


def reset_and_wait(sid, limit=60):
    """Cancella le LSP dello scenario e aspetta che siano sparite dal router (la rimozione richiede qualche secondo)."""
    call("POST", f"/api/pce/scenarios/{sid}/reset")
    end = time.time() + limit
    while time.time() < end:
        _, st = call("GET", f"/api/pce/scenarios/{sid}/status?phase=apply")
        if all(p["state"] == "assente" for p in st.get("policies", [])):
            return
        time.sleep(2)
    print("  ! le LSP dello scenario non sono sparite entro", limit, "s")


def run_one(sc, keep):
    sid = sc["id"]
    print(f"\n━━ {sc['title']} ({sid})\n   {sc['summary']}")
    reset_and_wait(sid)
    ok = True
    last = {}

    print("  ▸ Applico le policy")
    t0 = time.time()
    need(*call("POST", f"/api/pce/scenarios/{sid}/apply"), "apply")
    st = wait_phase(sid, "apply", t0, last)
    show(st["checks"])
    ok &= bool(st["allOk"])

    if sc.get("fault"):
        label = sc["fault"]
        print(f"  ▸ Guasto: {label}")
        t0 = time.time()
        need(*call("POST", f"/api/pce/scenarios/{sid}/fault"), "fault")
        st = wait_phase(sid, "fault", t0, last)
        show(st["checks"])
        ok &= bool(st["allOk"])

        print("  ▸ Ripristino")
        t0 = time.time()
        need(*call("POST", f"/api/pce/scenarios/{sid}/restore"), "restore")
        st = wait_phase(sid, "restore", t0, last)
        show(st["checks"])
        ok &= bool(st["allOk"])

    if not keep:
        reset_and_wait(sid)
    print(f"  {'✓ SUPERATO' if ok else '✗ FALLITO'}: {sc['title']}")
    return ok


def main():
    a = sys.argv[1:]
    if not a or a[0] in ("-h", "--help"):
        print(__doc__)
        return 0
    cmd = a[0]
    d = load()
    if cmd == "list":
        for s in d["scenarios"]:
            print(f"{s['id']:<16} {s['title']}\n{'':<16} {s['summary']}")
        return 0
    target = a[1] if len(a) > 1 and not a[1].startswith("-") else "all"
    if cmd == "reset":
        need(*call("POST", f"/api/pce/scenarios/{target}/reset"), "reset")
        print(f"✓ reset ({target})")
        return 0
    if cmd == "run":
        keep = "--keep" in a
        todo = d["scenarios"] if target == "all" else [s for s in d["scenarios"] if s["id"] == target]
        if not todo:
            sys.exit(f"scenario sconosciuto: {target} (vedi: list)")
        results = [run_one(s, keep) for s in todo]
        return 0 if all(results) else 1
    print(__doc__)
    return 2


if __name__ == "__main__":
    sys.exit(main())
