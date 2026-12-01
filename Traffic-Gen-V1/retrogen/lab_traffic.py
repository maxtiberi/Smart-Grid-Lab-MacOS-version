#!/usr/bin/env python3
"""
lab_traffic.py - RETROGEN consapevole del laboratorio Smart-Grid.

Capisce quali interfacce appartengono a ciascun router del lab e manda traffico a
una di esse, lanciando retrogen (--run) nel container giusto.

  lab_traffic.py discover              rilegge i router (gNMI) e aggiorna il modello
  lab_traffic.py list [ROUTER]         router -> interfacce, porte, MAC, vicini, da dove si raggiungono
  lab_traffic.py send TARGET [...]     invia traffico (TARGET = ROUTER[:INTERFACCIA])
  lab_traffic.py                       menu interattivo

TARGET: dc1 (tutte le interfacce IP), dc1:system, ACCESS1-1:TO-ACCESS1-2, ACCESS1-1:mgmt, ACCESS1-1:to-RTU

Come arriva il traffico a un'interfaccia del router:
  mgmt      dall'host, rete di management 192.168.30.0/24 (UDP/TCP L3)
  link      dal router VICINO: retrogen gira nel container del vicino e inietta frame L2 sulla sua
            porta collegata al link (MAC di destinazione = MAC della porta del router bersaglio)
  system    come i link, da un vicino (il pacchetto e' per un indirizzo locale del router)
  servizio  (interfacce VPRN) da un host che ha una scheda su quella VPRN, in L3 (RTU1 ...)

Tutto passa dalle porte reali del lab, che condividono banda con GOOSE e SCADA: SR-SIM inoltra
~1000 pacchetti/s per porta d'ingresso. Per questo il default e' prudente (100 pkt/s, 10 s),
oltre 500 pkt/s serve --force e il massimo assoluto e' 900 pkt/s per porta.
"""
import argparse
import ipaddress
import json
import os
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time
from concurrent.futures import ThreadPoolExecutor

HERE = os.path.dirname(os.path.abspath(__file__))
LAB_ROOT = os.path.abspath(os.path.join(HERE, "..", ".."))
RETROGEN = os.path.join(HERE, "retrogen.py")
CONFIG = os.environ.get("LAB_CONFIG", os.path.join(LAB_ROOT, "agentic-ip-lab", "config.json"))
CACHE = os.path.join(os.path.expanduser("~"), ".retrogen", "lab-model.json")
CACHE_MAX_AGE = 600
GNMI_USER = os.environ.get("LAB_USER", "admin")
GNMI_PASS = os.environ.get("LAB_PASS", "NokiaSros1!")
GNMI_PORT = 57400

DEFAULT_RATE, WARN_RATE, HARD_RATE = 100, 500, 900     # pacchetti/s per sorgente
DEFAULT_DURATION, MAX_DURATION = 10, 3600
REMOTE_SCRIPT, REMOTE_PROFILE = "/tmp/retrogen.py", "/tmp/lab-traffic-profile.json"

if sys.stdout.isatty():
    B, DIM, RED, GRN, YEL, CYN, RST = ("\033[1m", "\033[2m", "\033[31m", "\033[32m",
                                       "\033[33m", "\033[36m", "\033[0m")
else:
    B = DIM = RED = GRN = YEL = CYN = RST = ""


class LabError(Exception):
    pass


# =============================================================================
#  SCOPERTA: router, interfacce, porte, vicini
# =============================================================================

def _strip(o):
    """Toglie i prefissi 'nokia-conf:' / 'nokia-state:' dalle chiavi gNMI."""
    if isinstance(o, dict):
        return {k.split(":", 1)[-1]: _strip(v) for k, v in o.items()}
    if isinstance(o, list):
        return [_strip(v) for v in o]
    return o


def gnmi_get(mgmt, paths, kind="state"):
    cmd = ["gnmic", "-a", f"{mgmt}:{GNMI_PORT}", "-u", GNMI_USER, "-p", GNMI_PASS, "--insecure",
           "-e", "json_ietf", "get", "--format", "json", "--type", kind]
    for p in paths:
        cmd += ["--path", p]
    try:
        r = subprocess.run(cmd, capture_output=True, text=True, timeout=30)
    except (OSError, subprocess.SubprocessError) as e:
        raise LabError(f"gnmic: {e}")
    if r.returncode != 0:
        raise LabError(f"gnmic {mgmt}: {(r.stderr or r.stdout).strip()[:200]}")
    try:
        data = json.loads(r.stdout)
    except ValueError:
        raise LabError(f"gnmic {mgmt}: risposta non valida")
    out = []
    for notif in data:
        for u in notif.get("updates", []):
            vals = u.get("values", {})
            out.append((u.get("Path", ""), _strip(next(iter(vals.values())) if len(vals) == 1 else vals)))
    return out


def linux_if(port):
    """1/1/c3/1 -> e1-1-c3-1 (nome della veth nel container SR-SIM)."""
    return "e" + port.replace("/", "-")


def sap_port(sap_id):
    return str(sap_id).split(":")[0]


def discover_router(node):
    """Legge da un router interfacce Base, interfacce VPRN, SAP VPLS e MAC/stato delle porte."""
    mgmt = node["mgmt"]
    conf = gnmi_get(mgmt, ["/configure/router[router-name=Base]/interface",
                           "/configure/service/vprn", "/configure/service/vpls"], "config")
    st = gnmi_get(mgmt, ["/state/port[port-id=*]/hardware-mac-address",
                         "/state/port[port-id=*]/oper-state"], "state")
    ports = {}
    for path, val in st:
        if "port-id=" not in path:
            continue
        pid = path.split("port-id=", 1)[1].split("]", 1)[0]
        if pid.count("/") < 3:                 # solo le porte-canale 1/1/cX/1
            continue
        key = "mac" if path.endswith("hardware-mac-address") else "oper"
        ports.setdefault(pid, {"linux_if": linux_if(pid)})[key] = val

    ifaces = []
    for path, val in conf:
        if not isinstance(val, dict):
            continue
        if path.startswith("configure/router[") or path.startswith("configure/router/"):
            v = val
            ip = (v.get("ipv4", {}).get("primary", {}) or {})
            if not ip.get("address"):
                continue
            name = v.get("interface-name", "?")
            ifaces.append({"name": name, "kind": "system" if name == "system" else "link",
                           "ip": ip["address"], "prefix": ip.get("prefix-length", 32),
                           "port": v.get("port"), "admin": v.get("admin-state", "enable"),
                           "service": None})
        elif "/service/vprn" in path or path.startswith("configure/service/vprn"):
            for it in val.get("interface", []) or []:
                ip = (it.get("ipv4", {}).get("primary", {}) or {})
                saps = [sap_port(s.get("sap-id")) for s in it.get("sap", []) or []]
                if ip.get("address"):
                    ifaces.append({"name": it.get("interface-name", "?"), "kind": "service",
                                   "ip": ip["address"], "prefix": ip.get("prefix-length", 32),
                                   "port": saps[0] if saps else None,
                                   "admin": it.get("admin-state", "enable"),
                                   "service": f"VPRN {val.get('service-id')} {val.get('service-name', '')}".strip()})
        elif "/service/vpls" in path or path.startswith("configure/service/vpls"):
            for s in val.get("sap", []) or []:
                p = sap_port(s.get("sap-id"))
                ports.setdefault(p, {"linux_if": linux_if(p)})["vpls"] = \
                    f"VPLS {val.get('service-id')} {val.get('service-name', '')}".strip()
    ifaces.append({"name": "mgmt", "kind": "mgmt", "ip": mgmt, "prefix": 24, "port": None,
                   "admin": "enable", "service": None})
    for i in ifaces:
        p = ports.get(i["port"]) if i["port"] else None
        i["linux_if"] = p["linux_if"] if p else None
        i["mac"] = p.get("mac") if p else None
        i["oper"] = p.get("oper") if p else None
    return {"id": node["id"], "role": node.get("role"), "mgmt": mgmt,
            "sys": node.get("sys"), "interfaces": ifaces, "ports": ports}


def build_model():
    with open(CONFIG) as f:
        cfg = json.load(f)
    routers = {}
    with ThreadPoolExecutor(max_workers=7) as ex:
        futs = {n["id"]: ex.submit(discover_router, n) for n in cfg["nodes"]}
    for nid, fu in futs.items():
        try:
            routers[nid] = fu.result()
        except LabError as e:
            routers[nid] = {"id": nid, "mgmt": next(n["mgmt"] for n in cfg["nodes"] if n["id"] == nid),
                            "interfaces": [], "ports": {}, "error": str(e)}
    # vicini: dai link del modello del lab
    for l in cfg["links"]:
        for me, mp, other, op in ((l["a"], l["portA"], l["b"], l["portB"]),
                                  (l["b"], l["portB"], l["a"], l["portA"])):
            r = routers.get(me)
            if not r:
                continue
            pi = r["ports"].setdefault(mp, {"linux_if": linux_if(mp)})
            pi["peer"] = {"node": other, "port": op, "kind": "router", "link": l["id"]}
    for h in cfg.get("hosts", []):
        for a in h.get("attach", []):
            r = routers.get(a["node"])
            if r:
                pi = r["ports"].setdefault(a["port"], {"linux_if": linux_if(a["port"])})
                pi["peer"] = {"node": h["id"], "port": a["nic"], "kind": "host",
                              "ip": (a.get("ip") or "").split("/")[0] or None,
                              "service": a.get("service")}
    for r in routers.values():
        for i in r["interfaces"]:
            i["peer"] = r["ports"].get(i["port"], {}).get("peer") if i["port"] else None
        # interfacce di servizio senza SAP (es. loopback della VPRN): stesso servizio, stessi host
        for i in r["interfaces"]:
            if i["kind"] == "service" and not i["peer"]:
                sib = next((x for x in r["interfaces"] if x["kind"] == "service"
                            and x["service"] == i["service"] and x["peer"]), None)
                if sib:
                    i["peer"] = dict(sib["peer"], inherited=True)
    return {"generated": int(time.time()), "routers": routers,
            "hosts": [{"id": h["id"], "attach": h.get("attach", [])} for h in cfg.get("hosts", [])]}


def load_model(refresh=False):
    if not refresh:
        try:
            if time.time() - os.path.getmtime(CACHE) < CACHE_MAX_AGE:
                with open(CACHE) as f:
                    return json.load(f)
        except (OSError, ValueError):
            pass
    if not shutil.which("gnmic"):
        raise LabError("gnmic non trovato nel PATH (serve per leggere i router)")
    m = build_model()
    os.makedirs(os.path.dirname(CACHE), exist_ok=True)
    with open(CACHE, "w") as f:
        json.dump(m, f, indent=1)
    return m


# =============================================================================
#  PERCORSO: da dove si raggiunge un'interfaccia
# =============================================================================

def _iface(model, router, name):
    r = model["routers"].get(router)
    if not r:
        raise LabError(f"router sconosciuto: {router} (disponibili: {', '.join(model['routers'])})")
    for i in r["interfaces"]:
        if i["name"].lower() == name.lower():
            return i
    raise LabError(f"{router}: interfaccia '{name}' inesistente (ci sono: "
                   f"{', '.join(i['name'] for i in r['interfaces'])})")


def _neighbors(model, router):
    """Porte del router collegate a un altro router: [(porta, vicino, porta del vicino)]."""
    out = []
    for port, p in model["routers"][router]["ports"].items():
        peer = p.get("peer")
        if peer and peer["kind"] == "router" and p.get("mac"):
            out.append((port, peer["node"], peer["port"]))
    return sorted(out)


def _peer_ip(model, node, port):
    """IP dell'interfaccia IP del router 'node' sulla porta 'port' (sorgente dei pacchetti)."""
    for i in model["routers"][node]["interfaces"]:
        if i["port"] == port and i["kind"] == "link":
            return i["ip"]
    return None


def _has_python(container, cache={}):
    if container not in cache:
        r = subprocess.run(["docker", "exec", container, "sh", "-c", "command -v python3"],
                           capture_output=True, text=True)
        cache[container] = r.returncode == 0
    return cache[container]


def plan_path(model, router, iface, via=None):
    """Descrive come inviare traffico a router:iface -> dict con sorgente e campi del flusso."""
    t = _iface(model, router, iface)
    base = {"router": router, "iface": t["name"], "ip": t["ip"], "kind": t["kind"],
            "count_port": t["port"], "note": ""}
    if t["admin"] != "enable":
        raise LabError(f"{router}:{t['name']} e' in admin-state {t['admin']}")

    if t["kind"] == "mgmt":
        return dict(base, source="host", src_iface="", mode="L3-socket", src_ip="auto",
                    dst_mac="auto", route="host -> rete di management (L3)")

    if t["kind"] in ("link", "system"):
        # porta d'ingresso nel router bersaglio: la propria (link) oppure una verso il vicino scelto
        nb = _neighbors(model, router)
        if t["kind"] == "link":
            nb = [n for n in nb if n[0] == t["port"]]
            if not nb:
                raise LabError(f"{router}:{t['name']}: la porta {t['port']} non e' collegata a un altro router")
        if via:
            nb = [n for n in nb if n[1].lower() == via.lower()]
            if not nb:
                raise LabError(f"{router} non ha un vicino '{via}' utilizzabile")
        # primo vicino con porta attiva
        nb = [n for n in nb if model["routers"][router]["ports"][n[0]].get("oper", "up") == "up"] or nb
        if not nb:
            raise LabError(f"{router}: nessun vicino router raggiungibile")
        port, peer, peer_port = nb[0]
        src_ip = _peer_ip(model, peer, peer_port)
        if not src_ip:
            raise LabError(f"{peer}: nessun IP sulla porta {peer_port}")
        mac = model["routers"][router]["ports"][port]["mac"]
        return dict(base, source=peer, src_iface=linux_if(peer_port), mode="L2-raw", src_ip=src_ip,
                    dst_mac=mac, count_port=port,
                    route=f"{peer} ({linux_if(peer_port)}) -> {router} porta {port} (L2, MAC {mac})")

    # interfaccia di servizio (VPRN): da un host che ha una scheda su quel servizio
    peer = t.get("peer")
    cands = []
    for h in model["hosts"]:
        for a in h["attach"]:
            if a.get("ip") and a.get("service") and peer and a["service"] == peer.get("service"):
                cands.append((h["id"], a["nic"]))
    # prima l'host collegato direttamente alla SAP, poi gli altri del servizio
    cands.sort(key=lambda c: 0 if (peer and c[0] == peer["node"]) else 1)
    for host, nic in cands:
        if via and host.lower() != via.lower():
            continue
        if _has_python(host):
            direct = peer and host == peer["node"]
            return dict(base, source=host, src_iface=nic, mode="L3-socket", src_ip="auto", dst_mac="auto",
                        route=f"{host} ({nic}) -> servizio {t['service']} -> {router}:{t['name']} (L3"
                              f"{'' if direct else ', via VPRN'})")
    raise LabError(f"{router}:{t['name']}: nessun host con python3 collegato al servizio "
                   f"{t['service']} ({', '.join(c[0] for c in cands) or 'nessuno'})")


def expand_targets(model, specs):
    """['dc1', 'ACCESS1-1:TO-ACCESS1-2'] -> [(router, interfaccia)]; 'dc1' = tutte le interfacce IP."""
    out = []
    for s in specs:
        r, _, i = s.partition(":")
        match = [k for k in model["routers"] if k.lower() == r.lower()]
        if not match:
            raise LabError(f"router sconosciuto: {r} (disponibili: {', '.join(model['routers'])})")
        r = match[0]
        if i:
            out.append((r, _iface(model, r, i)["name"]))
        else:
            out += [(r, x["name"]) for x in model["routers"][r]["interfaces"]]
    seen, res = set(), []
    for t in out:
        if t not in seen:
            seen.add(t)
            res.append(t)
    return res


# =============================================================================
#  INVIO
# =============================================================================

def make_flow(p, a):
    name = f"{p['router']}-{p['iface']}"
    f = {"name": name[:40], "enabled": True, "mode": p["mode"], "iface": p["src_iface"] or "",
         "vlan": "0", "pcp": 0, "qinq": "0", "src_mac": "auto", "dst_mac": p["dst_mac"],
         "src_ip": p["src_ip"], "dst_ip": p["ip"], "proto": a.proto.upper(),
         "sport": str(a.sport), "dport": str(a.dport), "tcp_flags": a.flags,
         "ttl": a.ttl, "dscp": a.dscp, "size": a.size, "payload": "testo",
         "rate": a.rate, "count": 0, "duration": a.duration}
    if p["mode"] == "L3-socket" and a.proto.upper() == "TCP":
        f["size"] = max(1, a.size)
    return f


def read_counter(model, router, port):
    if not port:
        return None
    try:
        for _, v in gnmi_get(model["routers"][router]["mgmt"],
                             [f"/state/port[port-id={port}]/statistics/in-packets"]):
            return int(v)
    except (LabError, ValueError, TypeError):
        return None
    return None


def run_group(source, flows, duration, label):
    """Esegue retrogen --run per un gruppo di flussi, nel container 'source' (o sull'host)."""
    prof = {"retrogen": "1.0", "theme": 0, "flows": flows}
    with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False) as tf:
        json.dump(prof, tf)
        local_prof = tf.name
    try:
        if source == "host":
            cmd = [sys.executable, RETROGEN, "--run", local_prof, "--duration", str(duration)]
        else:
            for src, dst in ((RETROGEN, REMOTE_SCRIPT), (local_prof, REMOTE_PROFILE)):
                r = subprocess.run(["docker", "cp", src, f"{source}:{dst}"], capture_output=True, text=True)
                if r.returncode:
                    raise LabError(f"docker cp verso {source}: {r.stderr.strip()}")
            cmd = ["docker", "exec", source, "python3", REMOTE_SCRIPT, "--run", REMOTE_PROFILE,
                   "--duration", str(duration)]
        proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
        group_procs.append((source, proc))
        lines = []
        for line in proc.stdout:
            line = line.rstrip()
            lines.append(line)
            print(f"{DIM}[{label}]{RST} {line}", flush=True)
        proc.wait()
        return proc.returncode, lines
    finally:
        os.unlink(local_prof)
        if source != "host":
            subprocess.run(["docker", "exec", source, "rm", "-f", REMOTE_SCRIPT, REMOTE_PROFILE],
                           capture_output=True)


group_procs = []


def stop_all():
    for source, proc in group_procs:
        if proc.poll() is None:
            if source != "host":
                subprocess.run(["docker", "exec", source, "sh", "-c", f"pkill -f {REMOTE_SCRIPT}"],
                               capture_output=True)
            proc.terminate()


def cmd_send(a):
    model = load_model(a.refresh)
    targets = expand_targets(model, a.targets)
    if not 1 <= a.duration <= MAX_DURATION:
        raise LabError(f"durata: 1-{MAX_DURATION} secondi")
    if a.rate < 1:
        raise LabError("la velocita' deve essere almeno 1 pkt/s")
    if a.rate > HARD_RATE:
        raise LabError(f"massimo {HARD_RATE} pkt/s per flusso: SR-SIM inoltra ~1000 pkt/s per porta "
                       "e GOOSE/IS-IS passano dalle stesse porte")
    if a.rate > WARN_RATE and not a.force:
        raise LabError(f"{a.rate} pkt/s e' oltre {WARN_RATE}: puo' disturbare GOOSE e IS-IS. Usa --force se vuoi.")

    plans, skipped = [], []
    for r, i in targets:
        try:
            plans.append(plan_path(model, r, i, a.via))
        except LabError as e:
            skipped.append(f"{r}:{i}: {e}")
    if not plans:
        raise LabError("nessuna interfaccia raggiungibile.\n  " + "\n  ".join(skipped))

    # tetto sommato per porta d'ingresso del bersaglio
    per_port = {}
    for p in plans:
        k = (p["router"], p["count_port"] or p["iface"])
        per_port[k] = per_port.get(k, 0) + a.rate
    for (r, port), tot in per_port.items():
        if tot > HARD_RATE:
            raise LabError(f"{r} {port}: {tot} pkt/s sommati superano {HARD_RATE}: riduci --rate o i bersagli")

    print(f"\n{B}{CYN}Traffico verso il lab{RST}  {a.proto.upper()} {a.rate} pkt/s, {a.size} B, {a.duration} s")
    for p in plans:
        print(f"  {GRN}▸{RST} {p['router']}:{B}{p['iface']}{RST} {p['ip']:<16} {DIM}{p['route']}{RST}")
    for s in skipped:
        print(f"  {YEL}✗ {s}{RST}")
    if a.dry_run:
        print(f"\n{YEL}Prova a secco: nessun pacchetto inviato.{RST}")
        if a.show_profile:
            print(json.dumps([make_flow(p, a) for p in plans], indent=1))
        return 0
    if not a.yes and sys.stdin.isatty():
        if input("\nInviare? [s/N] ").strip().lower() not in ("s", "si", "y", "yes"):
            print("Annullato.")
            return 1

    groups = {}
    for p in plans:
        groups.setdefault(p["source"], []).append(p)
    before = {(p["router"], p["count_port"]): read_counter(model, p["router"], p["count_port"]) for p in plans}
    t0 = time.time()
    signal.signal(signal.SIGINT, lambda *_: (stop_all(), None)[1])
    signal.signal(signal.SIGTERM, lambda *_: (stop_all(), None)[1])
    results = {}

    def work(src, ps):
        try:
            results[src] = run_group(src, [make_flow(p, a) for p in ps], a.duration, src)
        except LabError as e:
            results[src] = (1, [str(e)])
            print(f"{RED}[{src}] {e}{RST}")

    th = [threading.Thread(target=work, args=(s, ps)) for s, ps in groups.items()]
    for t in th:
        t.start()
    for t in th:
        t.join()
    elapsed = time.time() - t0
    time.sleep(1)
    print(f"\n{B}Riepilogo{RST} ({elapsed:.0f} s)")
    rc = 0
    for src, (code, lines) in results.items():
        last = [l for l in lines if "pkt=" in l and "[" in l and "]" in l and "flusso" not in l]
        tail = [l for l in lines if l.strip().startswith(tuple(f"{p['router']}-" for p in groups[src]))]
        for l in tail:
            print(f"  {src}: {l.strip()}")
        rc |= 1 if code else 0
    for p in plans:
        key = (p["router"], p["count_port"])
        b4, now = before.get(key), read_counter(model, p["router"], p["count_port"])
        if b4 is not None and now is not None and p["count_port"]:
            print(f"  {p['router']} porta {p['count_port']}: in-packets +{now - b4:,} "
                  f"{DIM}(include il traffico normale della porta){RST}")
            before[key] = None
    return rc


# =============================================================================
#  ELENCO
# =============================================================================

def reach_text(model, router, i):
    try:
        p = plan_path(model, router, i["name"])
        return p["route"]
    except LabError as e:
        return f"{RED}non raggiungibile: {e}{RST}"


def cmd_list(a):
    model = load_model(a.refresh)
    if a.json:
        print(json.dumps(model, indent=1))
        return 0
    ids = [k for k in model["routers"] if not a.router or k.lower() == a.router.lower()]
    if not ids:
        raise LabError(f"router sconosciuto: {a.router}")
    for rid in ids:
        r = model["routers"][rid]
        print(f"\n{B}{CYN}{rid}{RST}  {r.get('role') or ''}  mgmt {r['mgmt']}  system {r.get('sys') or '-'}")
        if r.get("error"):
            print(f"  {RED}lettura fallita: {r['error']}{RST}")
            continue
        print(f"  {DIM}{'INTERFACCIA':<16}{'TIPO':<9}{'IP':<18}{'PORTA':<10}{'VETH':<12}{'MAC PORTA':<19}VICINO{RST}")
        for i in r["interfaces"]:
            peer = i.get("peer")
            pt = f"{peer['node']} ({peer['port']})" if peer else ""
            print(f"  {i['name']:<16}{i['kind']:<9}{i['ip'] + '/' + str(i['prefix']):<18}"
                  f"{i['port'] or '-':<10}{i['linux_if'] or '-':<12}{i['mac'] or '-':<19}{pt}")
            if a.paths:
                print(f"  {DIM}    ↳ {RST}{reach_text(model, rid, i)}")
        for port, p in sorted(r["ports"].items()):
            if p.get("vpls") and not any(i["port"] == port for i in r["interfaces"]):
                peer = p.get("peer")
                print(f"  {DIM}{'vpls-sap':<16}{'sap':<9}{'senza IP':<18}{port:<10}"
                      f"{p['linux_if']:<12}{p.get('mac') or '-':<19}{peer['node'] + ' (' + peer['port'] + ')' if peer else ''}"
                      f"  {p['vpls']}{RST}")
    return 0


def cmd_discover(a):
    m = load_model(True)
    n = sum(len(r["interfaces"]) for r in m["routers"].values())
    bad = [k for k, r in m["routers"].items() if r.get("error")]
    print(f"{GRN}✓{RST} {len(m['routers'])} router, {n} interfacce IP. Modello salvato in {CACHE}")
    for k in bad:
        print(f"  {RED}✗ {k}: {m['routers'][k]['error']}{RST}")
    return 1 if bad else 0


# =============================================================================
#  MENU INTERATTIVO
# =============================================================================

def ask(prompt, default=None):
    s = input(f"{prompt}{f' [{default}]' if default is not None else ''}: ").strip()
    return s if s else (str(default) if default is not None else "")


def pick(title, items):
    print(f"\n{B}{title}{RST}")
    for n, it in enumerate(items, 1):
        print(f"  {n:>2}) {it}")
    while True:
        s = input("Scelta (invio = annulla): ").strip()
        if not s:
            return None
        if s.isdigit() and 1 <= int(s) <= len(items):
            return int(s) - 1


def interactive():
    model = load_model()
    while True:
        rids = list(model["routers"])
        k = pick("Router di destinazione", [f"{r:<10} {model['routers'][r]['mgmt']}" for r in rids])
        if k is None:
            return 0
        rid = rids[k]
        ifs = [i for i in model["routers"][rid]["interfaces"]]
        lines = []
        for i in ifs:
            peer = i.get("peer")
            lines.append(f"{i['name']:<16}{i['ip']:<16}{i['port'] or '':<10}"
                         f"{('→ ' + peer['node']) if peer else ''}")
        j = pick(f"Interfaccia di {rid}", lines + ["TUTTE le interfacce"])
        if j is None:
            continue
        target = rid if j == len(ifs) else f"{rid}:{ifs[j]['name']}"
        proto = ask("Protocollo UDP/TCP", "UDP").upper()
        rate = int(ask("Velocita' pacchetti/s", DEFAULT_RATE))
        size = int(ask("Payload byte", 64))
        dur = int(ask("Durata secondi", DEFAULT_DURATION))
        argv = ["send", target, "--proto", proto, "--rate", str(rate), "--size", str(size),
                "--duration", str(dur)]
        if rate > WARN_RATE:
            argv.append("--force")
        try:
            cmd_send(build_parser().parse_args(argv))
        except LabError as e:
            print(f"{RED}✗ {e}{RST}")
        if ask("\nAltro invio? (s/n)", "s").lower() not in ("s", "si", "y"):
            return 0


# =============================================================================

def build_parser():
    ap = argparse.ArgumentParser(prog="lab_traffic.py", description=__doc__,
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--refresh", action="store_true", help="rilegge i router invece di usare il modello in cache")
    sub = ap.add_subparsers(dest="cmd")
    sub.add_parser("discover", help="rilegge i router via gNMI e salva il modello")
    ls = sub.add_parser("list", help="router, interfacce, porte, MAC, vicini")
    ls.add_argument("router", nargs="?")
    ls.add_argument("--paths", action="store_true", help="mostra da dove si raggiunge ogni interfaccia")
    ls.add_argument("--json", action="store_true", help="modello completo in JSON")
    sd = sub.add_parser("send", help="invia traffico a router[:interfaccia]")
    sd.add_argument("targets", nargs="+", metavar="TARGET")
    sd.add_argument("--rate", type=int, default=DEFAULT_RATE, help=f"pacchetti/s per flusso (default {DEFAULT_RATE})")
    sd.add_argument("--duration", type=int, default=DEFAULT_DURATION, help="secondi (default %(default)s)")
    sd.add_argument("--size", type=int, default=64, help="byte di payload (default %(default)s)")
    sd.add_argument("--proto", choices=["udp", "tcp", "UDP", "TCP"], default="udp")
    sd.add_argument("--sport", default="40000")
    sd.add_argument("--dport", default="5001")
    sd.add_argument("--flags", default="S", help="flag TCP in L2 (default S)")
    sd.add_argument("--ttl", type=int, default=64)
    sd.add_argument("--dscp", type=int, default=0)
    sd.add_argument("--via", help="vicino (o host) da cui inviare, invece del primo disponibile")
    sd.add_argument("--dry-run", action="store_true", help="mostra il percorso senza inviare")
    sd.add_argument("--show-profile", action="store_true", help="con --dry-run: stampa i flussi retrogen")
    sd.add_argument("--yes", "-y", action="store_true", help="non chiedere conferma")
    sd.add_argument("--force", action="store_true", help=f"consente piu' di {WARN_RATE} pkt/s")
    return ap


def main():
    ap = build_parser()
    a = ap.parse_args()
    try:
        if a.cmd is None:
            return interactive()
        return {"discover": cmd_discover, "list": cmd_list, "send": cmd_send}[a.cmd](a)
    except LabError as e:
        print(f"{RED}✗ {e}{RST}", file=sys.stderr)
        return 2
    except KeyboardInterrupt:
        stop_all()
        return 130


if __name__ == "__main__":
    sys.exit(main())
