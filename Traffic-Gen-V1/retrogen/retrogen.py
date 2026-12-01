#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
RETROGEN :: generatore di traffico TCP/UDP su VLAN e IP definiti dall'utente
-----------------------------------------------------------------------------
Interfaccia testuale a colori in stile anni '80. Usa SOLO la libreria standard
di Python 3 (>= 3.8): su Alpine Linux basta `apk add python3`.

Modalita' di generazione
  L2-raw     frame Ethernet costruiti byte per byte e inviati con un socket
             AF_PACKET: MAC, VLAN 802.1Q (anche QinQ 802.1ad), PCP, IPv4,
             porte e flag TCP arbitrari, checksum calcolati.  Richiede root.
  L3-socket  traffico tramite lo stack del kernel: UDP (sendto) oppure TCP
             reale (connect + handshake + stream).  Per una VLAN si usa come
             interfaccia una sub-interfaccia VLAN (es. eth0.100), creabile dal
             menu "Interfacce di rete".
"""

import argparse
import bisect
try:
    import curses
    HAVE_CURSES = True
except ImportError:          # es. container dei router: resta utilizzabile --run (senza interfaccia)
    HAVE_CURSES = False

    class _NoCurses:
        def __getattr__(self, name):
            return 0
    curses = _NoCurses()
import errno
import ipaddress
import json
import locale
import os
import platform
import re
import selectors
import socket
import struct
import subprocess
import sys
import threading
import time
from collections import deque
from functools import lru_cache

VERSION = "1.0"
PROG = "RETROGEN"

ETH_P_IP = 0x0800
ETH_P_8021Q = 0x8100
ETH_P_8021AD = 0x88A8
SO_BINDTODEVICE = getattr(socket, "SO_BINDTODEVICE", 25)
PROFILE_DIR = os.path.join(os.path.expanduser("~"), ".retrogen")
MAX_TEMPLATES = 8192          # combinazioni L2 pre-calcolate in memoria
MAX_UDP_SOCKETS = 1024
MAX_TCP_CONNS = 256


def is_root():
    return hasattr(os, "geteuid") and os.geteuid() == 0


# =============================================================================
#  PARSING DI LISTE / INTERVALLI  (VLAN, porte, indirizzi IP, MAC)
# =============================================================================

class SpecError(ValueError):
    pass


class RangeSet:
    """Sequenza di interi descritta da segmenti (inizio, quantita').
    Indicizzabile (modulo la lunghezza) senza espandere gli intervalli."""

    def __init__(self, segments):
        self.segs = [(s, c) for s, c in segments if c > 0]
        self.offs = []
        tot = 0
        for _, c in self.segs:
            self.offs.append(tot)
            tot += c
        self.total = tot

    def __len__(self):
        return self.total

    def __getitem__(self, i):
        i %= self.total
        k = bisect.bisect_right(self.offs, i) - 1
        return self.segs[k][0] + (i - self.offs[k])


def _items(text):
    text = re.sub(r"\s*-\s*", "-", str(text).strip())
    return [t for t in re.split(r"[,;\s]+", text) if t]


def _to_int(s, what):
    try:
        return int(s, 0)
    except ValueError:
        raise SpecError(f"{what}: '{s}' non e' un numero") from None


def parse_int_spec(text, lo, hi, what):
    items = _items(text)
    if not items:
        raise SpecError(f"{what}: valore mancante")
    segs = []
    for it in items:
        if "-" in it.lstrip("-"):
            a, b = it.split("-", 1)
            a, b = _to_int(a, what), _to_int(b, what)
        else:
            a = b = _to_int(it, what)
        if a > b:
            a, b = b, a
        if a < lo or b > hi:
            raise SpecError(f"{what}: '{it}' fuori intervallo {lo}-{hi}")
        segs.append((a, b - a + 1))
    return RangeSet(segs)


def parse_ip_spec(text, what="IP"):
    items = _items(text)
    if not items:
        raise SpecError(f"{what}: valore mancante")
    segs = []
    for it in items:
        try:
            if "/" in it:
                net = ipaddress.IPv4Network(it, strict=False)
                a, n = int(net.network_address), net.num_addresses
                if net.prefixlen < 31:          # esclude rete e broadcast
                    a, n = a + 1, n - 2
                segs.append((a, n))
            elif "-" in it:
                x, y = it.split("-", 1)
                a = int(ipaddress.IPv4Address(x))
                if "." in y:
                    b = int(ipaddress.IPv4Address(y))
                else:
                    last = int(y)
                    if not 0 <= last <= 255:
                        raise ValueError
                    b = (a & 0xFFFFFF00) | last
                if b < a:
                    a, b = b, a
                segs.append((a, b - a + 1))
            else:
                segs.append((int(ipaddress.IPv4Address(it)), 1))
        except ValueError:
            raise SpecError(f"{what}: '{it}' non valido") from None
    return RangeSet(segs)


def parse_mac(text):
    t = str(text).strip().lower().replace("-", ":").replace(".", "")
    if ":" not in t and len(t) == 12:
        t = ":".join(t[i:i + 2] for i in range(0, 12, 2))
    parts = t.split(":")
    try:
        if len(parts) != 6 or any(not 1 <= len(p) <= 2 for p in parts):
            raise ValueError
        return bytes(int(p, 16) for p in parts)
    except ValueError:
        raise SpecError(f"MAC '{text}' non valido (es. aa:bb:cc:dd:ee:ff)") from None


TCP_FLAG_BITS = {"F": 0x01, "S": 0x02, "R": 0x04, "P": 0x08,
                 "A": 0x10, "U": 0x20, "E": 0x40, "C": 0x80}


def parse_tcp_flags(text):
    v = 0
    for ch in str(text).upper().replace(" ", ""):
        if ch not in TCP_FLAG_BITS:
            raise SpecError(f"flag TCP '{ch}' sconosciuto (usa F S R P A U E C)")
        v |= TCP_FLAG_BITS[ch]
    return v


@lru_cache(maxsize=65536)
def int2ip(n):
    return socket.inet_ntoa(struct.pack("!I", n))


def mac2str(b):
    return ":".join(f"{x:02x}" for x in b)


# =============================================================================
#  INFORMAZIONI DI SISTEMA (interfacce, IP, ARP)
# =============================================================================

def _read(path, default=""):
    try:
        with open(path) as f:
            return f.read().strip()
    except OSError:
        return default


def iface_names():
    try:
        return sorted(os.listdir("/sys/class/net"))
    except OSError:
        return sorted(n for _, n in socket.if_nameindex())


def iface_ipv4_map():
    """{iface: ['10.0.0.1/24', ...]} - funziona sia con iproute2 sia con busybox."""
    out = {}
    try:
        txt = subprocess.run(["ip", "-4", "addr", "show"], capture_output=True,
                             text=True, timeout=3).stdout
    except (OSError, subprocess.SubprocessError):
        txt = ""
    cur = None
    for line in txt.splitlines():
        if line and not line[0].isspace():
            parts = line.split(":")
            cur = parts[1].strip().split("@")[0] if len(parts) > 1 else None
        else:
            l = line.strip()
            if l.startswith("inet ") and cur:
                out.setdefault(cur, []).append(l.split()[1])
    if not out:                                   # fallback: ioctl SIOCGIFADDR
        try:
            import fcntl
            s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
            for n in iface_names():
                try:
                    r = fcntl.ioctl(s.fileno(), 0x8915, struct.pack("256s", n[:15].encode()))
                    out[n] = [socket.inet_ntoa(r[20:24])]
                except OSError:
                    pass
            s.close()
        except (ImportError, OSError):
            pass
    return out


def iface_info(name, ipmap=None):
    base = f"/sys/class/net/{name}"
    ipmap = iface_ipv4_map() if ipmap is None else ipmap
    return {
        "name": name,
        "mac": _read(base + "/address", "?"),
        "state": _read(base + "/operstate", "?").upper(),
        "mtu": _read(base + "/mtu", "?"),
        "vlan": "DEVTYPE=vlan" in _read(base + "/uevent"),
        "ips": ipmap.get(name, []),
    }


def iface_first_ip(name):
    ips = iface_ipv4_map().get(name, [])
    return ips[0].split("/")[0] if ips else None


def default_iface():
    names = [n for n in iface_names() if n != "lo"]
    for n in names:
        if _read(f"/sys/class/net/{n}/operstate") == "up":
            return n
    return names[0] if names else "lo"


def arp_lookup(ip):
    try:
        with open("/proc/net/arp") as f:
            next(f)
            for line in f:
                p = line.split()
                if len(p) >= 4 and p[0] == ip and p[3] != "00:00:00:00:00:00":
                    return p[3]
    except (OSError, StopIteration):
        pass
    return None


def run_cmd(args):
    try:
        r = subprocess.run(args, capture_output=True, text=True, timeout=10)
        out = (r.stdout + r.stderr).strip()
        return r.returncode == 0, out
    except (OSError, subprocess.SubprocessError) as e:
        return False, str(e)


# =============================================================================
#  COSTRUZIONE PACCHETTI
# =============================================================================

def checksum(data):
    if len(data) % 2:
        data += b"\0"
    s = sum(struct.unpack("!%dH" % (len(data) // 2), data))
    while s >> 16:
        s = (s & 0xFFFF) + (s >> 16)
    return ~s & 0xFFFF


def make_payload(kind, size):
    if kind == "random":
        return os.urandom(size)
    if kind == "testo":
        pat = b"RETROGEN-TRAFFIC-GENERATOR-1986 "
        return (pat * (size // len(pat) + 1))[:size]
    return bytes(size)


def build_frame(dmac, smac, ctag, stag, pcp, sip, dip, proto, sport, dport,
                flags, ttl, dscp, payload, ip_id=0, seq=0):
    if proto == "UDP":
        pnum, ulen = 17, 8 + len(payload)
        pseudo = struct.pack("!4s4sBBH", sip, dip, 0, pnum, ulen)
        c = checksum(pseudo + struct.pack("!HHHH", sport, dport, ulen, 0) + payload) or 0xFFFF
        l4 = struct.pack("!HHHH", sport, dport, ulen, c) + payload
    else:
        pnum, tlen = 6, 20 + len(payload)
        ack = (seq * 7 + 1) & 0xFFFFFFFF if flags & 0x10 else 0
        hdr = struct.pack("!HHIIBBHHH", sport, dport, seq, ack, 5 << 4, flags, 65535, 0, 0)
        pseudo = struct.pack("!4s4sBBH", sip, dip, 0, pnum, tlen)
        c = checksum(pseudo + hdr + payload)
        l4 = hdr[:16] + struct.pack("!H", c) + hdr[18:] + payload
    iph = struct.pack("!BBHHHBBH4s4s", 0x45, (dscp << 2) & 0xFF, 20 + len(l4),
                      ip_id & 0xFFFF, 0x4000, ttl, pnum, 0, sip, dip)
    iph = iph[:10] + struct.pack("!H", checksum(iph)) + iph[12:]
    eth = dmac + smac
    if stag:
        eth += struct.pack("!HH", ETH_P_8021AD, (pcp << 13) | stag)
    if ctag:
        eth += struct.pack("!HH", ETH_P_8021Q, (pcp << 13) | ctag)
    frame = eth + struct.pack("!H", ETH_P_IP) + iph + l4
    if len(frame) < 60:
        frame += bytes(60 - len(frame))
    return frame


# =============================================================================
#  MODELLO DEL FLUSSO
# =============================================================================

MODES = ["L2-raw", "L3-socket"]
PROTOS = ["UDP", "TCP"]
PAYLOADS = ["zero", "random", "testo"]

FLOW_DEFAULTS = {
    "name": "flusso-1", "enabled": True, "mode": "L2-raw", "iface": "eth0",
    "vlan": "100", "pcp": 0, "qinq": "0",
    "src_mac": "auto", "dst_mac": "auto",
    "src_ip": "192.168.100.10", "dst_ip": "192.168.100.20",
    "proto": "UDP", "sport": "10000", "dport": "5001", "tcp_flags": "S",
    "ttl": 64, "dscp": 0,
    "size": 512, "payload": "testo", "rate": 1000, "count": 0, "duration": 0,
}
INT_FIELDS = {"pcp": (0, 7), "ttl": (1, 255), "dscp": (0, 63), "size": (0, 9000),
              "rate": (0, 10_000_000), "count": (0, 10**12), "duration": (0, 10**7)}
L2_ONLY = {"vlan", "pcp", "qinq", "src_mac", "dst_mac", "tcp_flags"}


def new_flow(n=1, iface=None):
    f = dict(FLOW_DEFAULTS)
    f["name"] = f"flusso-{n}"
    f["iface"] = iface or default_iface()
    return f


def normalize_flow(d):
    f = dict(FLOW_DEFAULTS)
    for k in FLOW_DEFAULTS:
        if k in d:
            f[k] = d[k]
    for k, (lo, hi) in INT_FIELDS.items():
        try:
            f[k] = max(lo, min(hi, int(f[k])))
        except (TypeError, ValueError):
            f[k] = FLOW_DEFAULTS[k]
    f["enabled"] = bool(f["enabled"])
    for k, opts in (("mode", MODES), ("proto", PROTOS), ("payload", PAYLOADS)):
        if f[k] not in opts:
            f[k] = FLOW_DEFAULTS[k]
    for k in FLOW_DEFAULTS:
        if isinstance(FLOW_DEFAULTS[k], str):
            f[k] = str(f[k])
    return f


class FlowPlan:
    """Versione 'compilata' e validata di un flusso. Solleva SpecError."""

    def __init__(self, fl, resolve=True):
        self.fl = fl
        self.mode, self.proto, self.iface = fl["mode"], fl["proto"], fl["iface"].strip()
        self.l2 = self.mode == "L2-raw"
        for k, (lo, hi) in INT_FIELDS.items():
            if not lo <= int(fl[k]) <= hi:
                raise SpecError(f"{k}: valore fuori intervallo {lo}-{hi}")
        self.pcp, self.ttl, self.dscp = int(fl["pcp"]), int(fl["ttl"]), int(fl["dscp"])
        self.rate, self.size = int(fl["rate"]), int(fl["size"])
        if self.l2 and not self.iface:
            raise SpecError("interfaccia obbligatoria in modalita' L2")
        if self.iface and resolve and not os.path.exists(f"/sys/class/net/{self.iface}"):
            raise SpecError(f"interfaccia '{self.iface}' inesistente")
        if not self.l2 and self.proto == "TCP" and self.size < 1:
            raise SpecError("TCP in L3 richiede payload >= 1 byte")

        self.ctags = parse_int_spec(fl["vlan"] or "0", 0, 4094, "VLAN")
        self.stags = parse_int_spec(fl["qinq"] or "0", 0, 4094, "S-VLAN")
        self.sports = parse_int_spec(fl["sport"], 0, 65535, "porta sorgente")
        self.dports = parse_int_spec(fl["dport"], 0 if self.l2 else 1, 65535, "porta destinazione")
        self.dsts = parse_ip_spec(fl["dst_ip"], "IP destinazione")
        self.flags = parse_tcp_flags(fl["tcp_flags"]) if self.l2 else 0

        src = fl["src_ip"].strip().lower()
        if src in ("", "auto"):
            if self.l2 and resolve:
                ip = iface_first_ip(self.iface)
                if not ip:
                    raise SpecError(f"IP sorgente 'auto': nessun IPv4 su {self.iface}")
                self.srcs = parse_ip_spec(ip)
            else:
                self.srcs = RangeSet([(0, 1)])        # 0.0.0.0 = scelto dal kernel
        else:
            self.srcs = parse_ip_spec(src, "IP sorgente")

        self.smac = self.dmac_fixed = None
        if self.l2:
            sm = fl["src_mac"].strip().lower()
            if sm in ("", "auto"):
                if resolve:
                    m = _read(f"/sys/class/net/{self.iface}/address")
                    self.smac = parse_mac(m) if m else bytes(6)
            else:
                self.smac = parse_mac(sm)
            dm = fl["dst_mac"].strip().lower()
            if dm not in ("", "auto"):
                self.dmac_fixed = parse_mac(dm)
        self._arp = {}

        if self.l2:
            self.dims = [self.ctags, self.stags, self.srcs, self.dsts, self.sports, self.dports]
        else:
            self.dims = [self.srcs, self.dsts, self.sports, self.dports]
        self.total = 1
        for d in self.dims:
            self.total *= len(d)
        self.payload = make_payload(fl["payload"], self.size) if resolve else b""

    def combo(self, i):
        out = []
        for d in self.dims:
            n = len(d)
            out.append(d[i % n])
            i //= n
        return out

    def dmac_for(self, dst):
        if self.dmac_fixed:
            return self.dmac_fixed
        m = self._arp.get(dst)
        if m is None:
            a = arp_lookup(int2ip(dst))
            m = parse_mac(a) if a else b"\xff" * 6
            self._arp[dst] = m
        return m

    def frame(self, i):
        ct, st, s, d, sp, dp = self.combo(i)
        return build_frame(self.dmac_for(d), self.smac, ct, st, self.pcp,
                           struct.pack("!I", s), struct.pack("!I", d), self.proto,
                           sp, dp, self.flags, self.ttl, self.dscp, self.payload,
                           ip_id=i, seq=(i * 2654435761) & 0xFFFFFFFF)

    def frame_len(self):
        if not self.l2:
            return self.size
        tags = 4 * ((1 if len(self.ctags) > 1 or self.ctags[0] else 0) +
                    (1 if len(self.stags) > 1 or self.stags[0] else 0))
        return max(60, 14 + tags + 20 + (8 if self.proto == "UDP" else 20) + self.size)


# =============================================================================
#  MOTORE DI TRASMISSIONE (un thread per flusso)
# =============================================================================

class FlowRunner(threading.Thread):
    def __init__(self, fl, stop_event):
        super().__init__(daemon=True)
        self.fl, self.stop_ev = fl, stop_event
        self.pkts = self.bytes = self.errors = 0
        self.last_error, self.status, self.done = "", "AVVIO", False
        self.t_start = self.t_end = self.t0 = None

    def err(self, e):
        self.errors += 1
        self.last_error = str(e)

    def run(self):
        self.t_start = time.perf_counter()
        try:
            plan = FlowPlan(self.fl)
            self.status = "TX"
            if plan.l2:
                self._raw(plan)
            elif plan.proto == "UDP":
                self._udp(plan)
            else:
                self._tcp(plan)
            self.status = "STOP" if self.stop_ev.is_set() else "FINE"
        except Exception as e:            # noqa: BLE001 - mostrato all'utente
            self.err(e)
            self.status = "ERRORE"
        finally:
            self.t_end = time.perf_counter()
            self.done = True

    def elapsed(self):
        if self.t_start is None:
            return 0.0
        return (self.t_end or time.perf_counter()) - self.t_start

    def _finished(self, sent):
        fl = self.fl
        return (self.stop_ev.is_set()
                or (fl["count"] and sent >= fl["count"])
                or (fl["duration"] and time.perf_counter() - self.t_start >= fl["duration"]))

    def _pace(self, sent, rate):
        if rate <= 0:
            return
        target = self.t0 + sent / rate
        while True:
            d = target - time.perf_counter()
            if d <= 0.0002 or self.stop_ev.is_set():
                return
            time.sleep(min(d, 0.1))

    # --- L2: frame grezzi via AF_PACKET -------------------------------------
    def _raw(self, plan):
        s = socket.socket(socket.AF_PACKET, socket.SOCK_RAW, 0)
        try:
            s.setsockopt(socket.SOL_SOCKET, socket.SO_SNDBUF, 4 << 20)
        except OSError:
            pass
        s.bind((plan.iface, 0))
        tpl = [plan.frame(i) for i in range(plan.total)] if plan.total <= MAX_TEMPLATES else None
        n = len(tpl) if tpl else 0
        send, rate, sent = s.send, plan.rate, 0
        self.t0 = time.perf_counter()
        try:
            while not self._finished(sent):
                self._pace(sent, rate)
                fr = tpl[sent % n] if tpl else plan.frame(sent)
                try:
                    send(fr)
                    self.pkts += 1
                    self.bytes += len(fr)
                except OSError as e:
                    if e.errno in (errno.ENOBUFS, errno.EAGAIN):
                        time.sleep(0.0005)
                        continue                      # coda piena: ritenta
                    self.err(e)
                    time.sleep(0.05)
                sent += 1
        finally:
            s.close()

    def _l3_socket(self, plan, kind):
        s = socket.socket(socket.AF_INET, kind)
        s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        if plan.iface:
            try:
                s.setsockopt(socket.SOL_SOCKET, SO_BINDTODEVICE, plan.iface.encode())
            except OSError as e:
                self.last_error = f"SO_BINDTODEVICE {plan.iface}: {e} (serve root)"
        s.setsockopt(socket.IPPROTO_IP, socket.IP_TOS, (plan.dscp << 2) & 0xFF)
        s.setsockopt(socket.IPPROTO_IP, socket.IP_TTL, plan.ttl)
        return s

    # --- L3: UDP ---------------------------------------------------------------
    def _udp(self, plan):
        socks = {}
        payload, rate, sent = plan.payload, plan.rate, 0
        self.t0 = time.perf_counter()
        try:
            while not self._finished(sent):
                self._pace(sent, rate)
                src, dst, sp, dp = plan.combo(sent)
                key = (src, sp)
                sk = socks.get(key)
                try:
                    if sk is None:
                        if len(socks) >= MAX_UDP_SOCKETS:
                            raise RuntimeError(f"max {MAX_UDP_SOCKETS} coppie IP/porta sorgente")
                        sk = self._l3_socket(plan, socket.SOCK_DGRAM)
                        sk.setsockopt(socket.SOL_SOCKET, socket.SO_BROADCAST, 1)
                        sk.bind((int2ip(src), sp))
                        socks[key] = sk
                    sk.sendto(payload, (int2ip(dst), dp))
                    self.pkts += 1
                    self.bytes += len(payload)
                except OSError as e:
                    if e.errno in (errno.ENOBUFS, errno.EAGAIN):
                        time.sleep(0.0005)
                        continue
                    self.err(e)
                    time.sleep(0.02)
                sent += 1
        finally:
            for sk in socks.values():
                sk.close()

    # --- L3: TCP con connessioni reali ----------------------------------------
    def _tcp(self, plan):
        ncon = min(plan.total, MAX_TCP_CONNS)
        conns = [None] * ncon
        retry = [0.0] * ncon
        payload, rate, sent, i = plan.payload, plan.rate, 0, 0
        self.t0 = time.perf_counter()
        try:
            while not self._finished(sent):
                self._pace(sent, rate)
                k = i % ncon
                i += 1
                sk = conns[k]
                if sk is None:
                    now = time.perf_counter()
                    if now < retry[k]:
                        if all(c is None for c in conns):
                            time.sleep(0.05)
                        continue
                    src, dst, sp, dp = plan.combo(k)
                    try:
                        sk = self._l3_socket(plan, socket.SOCK_STREAM)
                        sk.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
                        if src or sp:
                            sk.bind((int2ip(src), sp))
                        sk.settimeout(3)
                        sk.connect((int2ip(dst), dp))
                        conns[k] = sk
                    except OSError as e:
                        self.err(f"connect {int2ip(dst)}:{dp}: {e}")
                        retry[k] = time.perf_counter() + 1.0
                        if sk:
                            sk.close()
                        continue
                try:
                    sk.sendall(payload)
                    self.pkts += 1
                    self.bytes += len(payload)
                    sent += 1
                except OSError as e:
                    self.err(e)
                    sk.close()
                    conns[k] = None
                    retry[k] = time.perf_counter() + 1.0
        finally:
            for sk in conns:
                if sk:
                    sk.close()


# =============================================================================
#  RICEVITORE / CONTATORE (per test tra due macchine)
# =============================================================================

class Receiver(threading.Thread):
    def __init__(self, proto, bind_ip, port, stop_event):
        super().__init__(daemon=True)
        self.proto, self.bind_ip, self.port, self.stop_ev = proto, bind_ip, port, stop_event
        self.pkts = self.bytes = self.errors = 0
        self.peers, self.last_error, self.status, self.done = set(), "", "AVVIO", False
        self.t_start = time.perf_counter()

    def run(self):
        try:
            (self._udp if self.proto == "UDP" else self._tcp)()
            self.status = "STOP"
        except Exception as e:            # noqa: BLE001
            self.errors += 1
            self.last_error = str(e)
            self.status = "ERRORE"
        finally:
            self.done = True

    def _udp(self):
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        s.bind((self.bind_ip, self.port))
        s.settimeout(0.3)
        self.status = "ASCOLTO"
        try:
            while not self.stop_ev.is_set():
                try:
                    data, addr = s.recvfrom(65535)
                except socket.timeout:
                    continue
                self.pkts += 1
                self.bytes += len(data)
                self.peers.add(addr[0])
        finally:
            s.close()

    def _tcp(self):
        sel = selectors.DefaultSelector()
        ls = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        ls.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        ls.bind((self.bind_ip, self.port))
        ls.listen(128)
        ls.setblocking(False)
        sel.register(ls, selectors.EVENT_READ, None)
        self.status = "ASCOLTO"
        try:
            while not self.stop_ev.is_set():
                for key, _ in sel.select(0.3):
                    if key.data is None:
                        c, addr = ls.accept()
                        c.setblocking(False)
                        sel.register(c, selectors.EVENT_READ, addr)
                        self.peers.add(addr[0])
                    else:
                        try:
                            data = key.fileobj.recv(262144)
                        except OSError:
                            data = b""
                        if data:
                            self.pkts += 1
                            self.bytes += len(data)
                        else:
                            sel.unregister(key.fileobj)
                            key.fileobj.close()
        finally:
            for key in list(sel.get_map().values()):
                key.fileobj.close()
            sel.close()


# =============================================================================
#  PROFILI
# =============================================================================

def save_profile(path, flows, theme=0):
    os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
    with open(path, "w") as f:
        json.dump({"retrogen": VERSION, "theme": theme, "flows": flows}, f, indent=2)


def load_profile(path):
    with open(path) as f:
        data = json.load(f)
    if isinstance(data, list):
        data = {"flows": data}
    flows = [normalize_flow(x) for x in data.get("flows", []) if isinstance(x, dict)]
    if not flows:
        raise ValueError("il profilo non contiene flussi")
    return flows, int(data.get("theme", 0))


def profile_path(name):
    if "/" in name or os.path.isfile(name):
        return name
    return os.path.join(PROFILE_DIR, name if name.endswith(".json") else name + ".json")


# =============================================================================
#  FORMATTAZIONE
# =============================================================================

def human(n, unit=""):
    for suf in ("", "K", "M", "G", "T"):
        if abs(n) < 1000 or suf == "T":
            return f"{n:.0f}{suf}{unit}" if suf == "" else f"{n:.2f}{suf}{unit}"
        n /= 1000.0
    return str(n)


def hms(sec):
    sec = int(sec)
    return f"{sec // 3600:02d}:{sec % 3600 // 60:02d}:{sec % 60:02d}"


# =============================================================================
#  INTERFACCIA TESTUALE  (curses, stile anni '80)
# =============================================================================

BANNER = [
    r" ____  _____ _____ ____   ___   ____ _____ _   _ ",
    r"|  _ \| ____|_   _|  _ \ / _ \ / ___| ____| \ | |",
    r"| |_) |  _|   | | | |_) | | | | |  _|  _| |  \| |",
    r"|  _ <| |___  | | |  _ <| |_| | |_| | |___| |\  |",
    r"|_| \_\_____| |_| |_| \_\\___/ \____|_____|_| \_|",
]

# (nome, primo piano, sfondo, accento, valori)
THEMES = [
    ("FOSFORI VERDI", curses.COLOR_GREEN, curses.COLOR_BLACK, curses.COLOR_WHITE, curses.COLOR_YELLOW),
    ("MONITOR AMBRA", curses.COLOR_YELLOW, curses.COLOR_BLACK, curses.COLOR_WHITE, curses.COLOR_YELLOW),
    ("HOME COMPUTER BLU", curses.COLOR_CYAN, curses.COLOR_BLUE, curses.COLOR_WHITE, curses.COLOR_YELLOW),
    ("CGA MAGENTA/CIANO", curses.COLOR_CYAN, curses.COLOR_BLACK, curses.COLOR_MAGENTA, curses.COLOR_WHITE),
]

# (chiave, etichetta, tipo, aiuto)
FIELDS = [
    ("-", "GENERALE", "sep", ""),
    ("name", "Nome flusso", "str", "Nome descrittivo del flusso."),
    ("enabled", "Abilitato", "bool", "Solo i flussi abilitati vengono avviati."),
    ("mode", "Modalita'", "choice:mode",
     "L2-raw: frame Ethernet costruiti a mano (VLAN/MAC). L3-socket: stack kernel, TCP reale."),
    ("iface", "Interfaccia", "iface", "Interfaccia di uscita. In L3 per una VLAN usa es. eth0.100."),
    ("-", "LIVELLO 2  (solo L2-raw)", "sep", ""),
    ("vlan", "VLAN ID (C-tag 802.1Q)", "vlan", "0 = senza tag.  Es: 100   100,200   100-110"),
    ("pcp", "Priorita' 802.1p (PCP)", "int", "Classe di servizio 0-7 nel tag VLAN."),
    ("qinq", "S-VLAN esterna (QinQ)", "vlan", "Tag esterno 802.1ad (0x88A8). 0 = disabilitato."),
    ("src_mac", "MAC sorgente", "mac", "auto = MAC dell'interfaccia, oppure aa:bb:cc:dd:ee:ff"),
    ("dst_mac", "MAC destinazione", "mac", "auto = da tabella ARP (fallback broadcast)."),
    ("-", "LIVELLO 3 / 4", "sep", ""),
    ("src_ip", "IP sorgente", "ip", "auto = IP interfaccia.  Es: 10.0.0.1  10.0.0.1-50  10.0.0.0/24"),
    ("dst_ip", "IP destinazione", "ip", "Es: 10.0.0.2   10.0.0.2-10.0.0.99   10.0.1.0/24"),
    ("proto", "Protocollo", "choice:proto", "UDP oppure TCP."),
    ("sport", "Porta sorgente", "port", "Es: 10000   10000-10100   (0 = scelta dal kernel in L3)"),
    ("dport", "Porta destinazione", "port", "Es: 5001   80,443   5000-5100"),
    ("tcp_flags", "Flag TCP (solo L2)", "flags", "S=SYN A=ACK F=FIN R=RST P=PSH U=URG. Es: S  SA  PA"),
    ("ttl", "TTL", "int", "Time To Live IPv4 (1-255)."),
    ("dscp", "DSCP", "int", "Differentiated Services 0-63 (es. 46 = EF)."),
    ("-", "CARICO", "sep", ""),
    ("size", "Payload (byte)", "int", "Byte di dati dopo l'header UDP/TCP (0-9000)."),
    ("payload", "Contenuto payload", "choice:payload", "zero, random oppure testo ripetuto."),
    ("rate", "Velocita' (pacchetti/s)", "int", "0 = massima velocita' possibile."),
    ("count", "Numero pacchetti", "int", "0 = infinito."),
    ("duration", "Durata (secondi)", "int", "0 = illimitata (stop con ESC)."),
]
CHOICES = {"mode": MODES, "proto": PROTOS, "payload": PAYLOADS}

HELP = [
    "RETROGEN genera traffico TCP/UDP verso VLAN e indirizzi IP scelti da te.",
    "",
    "== MODALITA' ==",
    " L2-raw     Costruisce il frame Ethernet completo (MAC, tag 802.1Q / QinQ,",
    "            PCP, IPv4, UDP/TCP con checksum) e lo invia con AF_PACKET.",
    "            Nessun handshake: ideale per test di switch, trunk VLAN, ACL,",
    "            QoS e firewall. Richiede root.",
    " L3-socket  Usa lo stack del kernel: datagrammi UDP o TCP reale con",
    "            connessione. Per uscire su una VLAN usa una sub-interfaccia",
    "            (es. eth0.100) creata dal menu INTERFACCE DI RETE.",
    "",
    "== SINTASSI DEI CAMPI ==",
    " VLAN       100  |  100,200  |  100-110  |  0 = senza tag",
    " IP         10.0.0.1  |  10.0.0.1-50  |  10.0.0.1-10.0.1.20  |  10.0.0.0/24",
    " Porte      5001  |  5000-5100  |  53,123,5001",
    " MAC        aa:bb:cc:dd:ee:ff  |  auto",
    " Flag TCP   S=SYN A=ACK F=FIN R=RST P=PSH U=URG  (es. S, SA, PA)",
    "",
    " Con piu' valori il generatore ruota su tutte le combinazioni",
    " (VLAN x S-VLAN x IP sorg x IP dest x porta sorg x porta dest).",
    "",
    "== CONTATORI ==",
    " In L2 i byte sono quelli del frame (senza FCS); in L3 solo il payload.",
    " Velocita' 0 = massimo possibile: Python arriva tipicamente a 50-300 kpps",
    " per flusso, a seconda della CPU.",
    "",
    "== RICEVITORE ==",
    " Su una seconda macchina avvia RICEVITORE per contare pacchetti UDP o",
    " accettare connessioni TCP sulla porta scelta.",
    "",
    "== TASTI ==",
    " Frecce o j/k: muovi   INVIO: seleziona   ESC o q: indietro",
    " Numeri e lettere tra [ ]: scorciatoie.  Nei campi a scelta: SPAZIO, <- ->",
    "",
    "== RIGA DI COMANDO ==",
    " retrogen.py --run profilo.json [--duration 30]   avvio senza interfaccia",
    " retrogen.py --profile profilo.json               carica all'avvio",
    " retrogen.py --list-ifaces                         elenca le interfacce",
    "",
    f" Profili salvati in: {PROFILE_DIR}",
]


def is_enter(k):
    return k in ("\n", "\r", curses.KEY_ENTER, 10, 13)


def is_esc(k):
    return k in ("\x1b", 27)


def is_up(k):
    return k in (curses.KEY_UP, "k", "K")


def is_down(k):
    return k in (curses.KEY_DOWN, "j", "J")


class App:
    def __init__(self, scr, args):
        self.scr, self.args = scr, args
        self.flows = [new_flow(1)]
        self.cur = 0
        self.theme = args.theme % len(THEMES)
        enc = (locale.getpreferredencoding(False) or "").upper()
        self.utf8 = ("UTF-8" in enc or "UTF8" in enc) and not args.ascii
        self.msg, self.msg_err = "", False
        self.colors = curses.has_colors()
        if args.profile:
            try:
                self.flows, self.theme = load_profile(profile_path(args.profile))
                self.say(f"Profilo caricato: {args.profile}")
            except (OSError, ValueError) as e:
                self.say(f"Errore caricamento profilo: {e}", True)
        self.setup()

    # ---------------------------------------------------------------- base --
    def setup(self):
        try:
            curses.curs_set(0)
        except curses.error:
            pass
        try:
            curses.set_escdelay(25)
        except AttributeError:
            os.environ.setdefault("ESCDELAY", "25")
        self.scr.keypad(True)
        self.apply_theme()

    def apply_theme(self):
        if not self.colors:
            return
        curses.start_color()
        _, fg, bg, acc, val = THEMES[self.theme]
        curses.init_pair(1, fg, bg)
        curses.init_pair(2, bg, fg)
        curses.init_pair(3, acc, bg)
        curses.init_pair(4, curses.COLOR_RED if bg != curses.COLOR_RED else curses.COLOR_WHITE, bg)
        curses.init_pair(5, val, bg)
        curses.init_pair(6, bg, acc)
        self.scr.bkgd(" ", curses.color_pair(1))

    def A(self, kind):
        if not self.colors:
            return {"norm": 0, "hi": curses.A_REVERSE, "acc": curses.A_BOLD, "err": curses.A_BOLD,
                    "val": curses.A_BOLD, "bar": curses.A_REVERSE, "dim": curses.A_DIM}[kind]
        return {"norm": curses.color_pair(1), "hi": curses.color_pair(2) | curses.A_BOLD,
                "acc": curses.color_pair(3) | curses.A_BOLD, "err": curses.color_pair(4) | curses.A_BOLD,
                "val": curses.color_pair(5) | curses.A_BOLD, "bar": curses.color_pair(6) | curses.A_BOLD,
                "dim": curses.color_pair(1) | curses.A_DIM}[kind]

    def say(self, text, err=False):
        self.msg, self.msg_err = text, err

    def put(self, y, x, s, attr=0, win=None):
        win = win or self.scr
        h, w = win.getmaxyx()
        if y < 0 or y >= h or x < 0 or x >= w - 1:
            return
        s = str(s)[: w - x - 1]
        try:
            win.addstr(y, x, s, attr)
        except curses.error:
            pass

    def getkey(self, win=None):
        try:
            k = (win or self.scr).get_wch()
        except curses.error:
            return None
        except KeyboardInterrupt:
            return "\x1b"
        if k == curses.KEY_RESIZE:
            return k
        self.msg = ""
        return k

    def too_small(self):
        h, w = self.scr.getmaxyx()
        if h >= 24 and w >= 80:
            return False
        self.scr.erase()
        self.put(0, 0, f"TERMINALE TROPPO PICCOLO: {w}x{h} (minimo 80x24)", self.A("err"))
        self.put(1, 0, "Allarga la finestra oppure premi ESC.", self.A("norm"))
        self.scr.refresh()
        return True

    def frame(self, title, hints=""):
        s = self.scr
        s.erase()
        h, w = s.getmaxyx()
        s.attron(self.A("norm"))
        s.box()
        s.attroff(self.A("norm"))
        t = f"[ {PROG} v{VERSION} :: {title} ]"
        self.put(0, max(2, (w - len(t)) // 2), t, self.A("acc"))
        tag = " ROOT " if is_root() else " UTENTE "
        self.put(0, 2, tag, self.A("hi") if is_root() else self.A("err"))
        clock = time.strftime(" %H:%M:%S ")
        self.put(0, w - len(clock) - 2, clock, self.A("val"))
        if hints:
            self.put(h - 1, 2, f" {hints} ", self.A("hi"))
        if self.msg:
            self.put(h - 2, 2, (">> " + self.msg)[: w - 4], self.A("err" if self.msg_err else "val"))

    # -------------------------------------------------------------- dialoghi --
    def popup(self, hgt, wid, title):
        h, w = self.scr.getmaxyx()
        hgt, wid = min(hgt, h - 2), min(wid, w - 2)
        win = curses.newwin(hgt, wid, (h - hgt) // 2, (w - wid) // 2)
        win.keypad(True)
        win.bkgd(" ", self.A("norm"))
        win.erase()
        win.attron(self.A("acc"))
        win.box()
        win.attroff(self.A("acc"))
        t = f"[ {title} ]"
        self.put(0, max(1, (wid - len(t)) // 2), t, self.A("acc"), win)
        return win

    def ask(self, label, default=""):
        """Riga di input con modifica. Ritorna la stringa oppure None (ESC)."""
        h, w = self.scr.getmaxyx()
        bw = min(w - 4, 70)
        fw = bw - 6
        buf, pos, off = list(str(default)), len(str(default)), 0
        try:
            curses.curs_set(1)
        except curses.error:
            pass
        try:
            while True:
                win = self.popup(6, bw, "INSERIMENTO")
                self.put(1, 2, label[: bw - 4], self.A("val"), win)
                if pos < off:
                    off = pos
                if pos > off + fw - 1:
                    off = pos - fw + 1
                self.put(2, 2, "> ", self.A("acc"), win)
                self.put(2, 4, "".join(buf[off:off + fw]).ljust(fw), self.A("hi"), win)
                self.put(4, 2, "INVIO=OK  ESC=ANNULLA  ^U=CANCELLA", self.A("dim"), win)
                win.move(2, 4 + pos - off)
                win.refresh()
                k = self.getkey(win)
                if is_enter(k):
                    return "".join(buf).strip()
                if is_esc(k):
                    return None
                if k in (curses.KEY_BACKSPACE, "\x7f", "\b", 127, 8):
                    if pos > 0:
                        del buf[pos - 1]
                        pos -= 1
                elif k == curses.KEY_DC:
                    if pos < len(buf):
                        del buf[pos]
                elif k == curses.KEY_LEFT:
                    pos = max(0, pos - 1)
                elif k == curses.KEY_RIGHT:
                    pos = min(len(buf), pos + 1)
                elif k in (curses.KEY_HOME, "\x01"):
                    pos = 0
                elif k in (curses.KEY_END, "\x05"):
                    pos = len(buf)
                elif k == "\x15":
                    buf, pos, off = [], 0, 0
                elif isinstance(k, str) and k.isprintable() and len(buf) < 200:
                    buf.insert(pos, k)
                    pos += 1
        finally:
            try:
                curses.curs_set(0)
            except curses.error:
                pass
            self.scr.touchwin()

    def confirm(self, text):
        lines = text.split("\n")
        win = self.popup(len(lines) + 4, max(40, max(len(l) for l in lines) + 6), "CONFERMA")
        for i, l in enumerate(lines):
            self.put(1 + i, 3, l, self.A("val"), win)
        self.put(len(lines) + 2, 3, "[S]I  /  [N]O", self.A("hi"), win)
        win.refresh()
        while True:
            k = self.getkey(win)
            if k in ("s", "S", "y", "Y"):
                res = True
                break
            if k in ("n", "N") or is_esc(k):
                res = False
                break
        self.scr.touchwin()
        return res

    def message(self, title, lines, err=False):
        if isinstance(lines, str):
            lines = lines.split("\n")
        h, w = self.scr.getmaxyx()
        lines = lines[: h - 6]
        wid = min(w - 4, max(36, max((len(l) for l in lines), default=0) + 6))
        win = self.popup(len(lines) + 4, wid, title)
        for i, l in enumerate(lines):
            self.put(1 + i, 3, l, self.A("err" if err else "val"), win)
        self.put(len(lines) + 2, 3, "PREMI UN TASTO", self.A("hi"), win)
        win.refresh()
        while self.getkey(win) in (None, curses.KEY_RESIZE):
            pass
        self.scr.touchwin()

    def pick(self, title, options, current=0):
        """Lista a comparsa. Ritorna l'indice scelto o None."""
        if not options:
            return None
        h, w = self.scr.getmaxyx()
        sel, top = max(0, min(current, len(options) - 1)), 0
        vis = min(len(options), h - 8)
        wid = min(w - 4, max(len(title) + 8, max(len(o) for o in options) + 8))
        while True:
            win = self.popup(vis + 4, wid, title)
            if sel < top:
                top = sel
            if sel >= top + vis:
                top = sel - vis + 1
            for r in range(vis):
                i = top + r
                if i >= len(options):
                    break
                a = self.A("hi") if i == sel else self.A("norm")
                self.put(2 + r, 2, (" " + options[i]).ljust(wid - 4)[: wid - 4], a, win)
            win.refresh()
            k = self.getkey(win)
            if is_up(k):
                sel = (sel - 1) % len(options)
            elif is_down(k):
                sel = (sel + 1) % len(options)
            elif is_enter(k):
                self.scr.touchwin()
                return sel
            elif is_esc(k) or k in ("q", "Q"):
                self.scr.touchwin()
                return None

    # ---------------------------------------------------------------- menu --
    def menu(self, title, items, sel=0, banner=False, info=None):
        """items: [(tasto, etichetta, descrizione)]. Ritorna indice o -1."""
        while True:
            if self.too_small():
                if is_esc(self.getkey()):
                    return -1
                continue
            h, w = self.scr.getmaxyx()
            self.frame(title, "FRECCE Muovi  INVIO Seleziona  TASTO Scorciatoia  ESC Indietro")
            y = 2
            if banner:
                if h >= 34:
                    bx = (w - len(BANNER[0])) // 2
                    for i, l in enumerate(BANNER):
                        self.put(y + i, bx, l, self.A("acc"))
                    y += len(BANNER)
                    sub = ">> GENERATORE DI TRAFFICO L2/L3  -  TCP/UDP SU VLAN <<"
                    self.put(y + 1, (w - len(sub)) // 2, sub, self.A("val"))
                    y += 3
                else:
                    sub = f"*** {PROG} ***  GENERATORE DI TRAFFICO L2/L3 - TCP/UDP SU VLAN"
                    self.put(y, (w - len(sub)) // 2, sub, self.A("acc"))
                    y += 2
            bw = max(len(l) for _, l, _ in items) + 10
            x = (w - bw) // 2
            self.put(y, x, "+" + "-" * (bw - 2) + "+", self.A("norm"))
            for i, (key, label, _) in enumerate(items):
                a = self.A("hi") if i == sel else self.A("norm")
                self.put(y + 1 + i, x, "|", self.A("norm"))
                self.put(y + 1 + i, x + 1, f"  [{key}] {label}".ljust(bw - 2), a)
                self.put(y + 1 + i, x + bw - 1, "|", self.A("norm"))
                if i == sel:
                    self.put(y + 1 + i, x - 3, ">>", self.A("acc"))
            self.put(y + 1 + len(items), x, "+" + "-" * (bw - 2) + "+", self.A("norm"))
            yy = y + len(items) + 3
            for line in (info() if info else []):
                if yy >= h - 4:
                    break
                self.put(yy, max(2, (w - len(line)) // 2), line, self.A("dim"))
                yy += 1
            desc = items[sel][2]
            self.put(h - 3, max(2, (w - len(desc)) // 2), desc, self.A("val"))
            self.scr.refresh()
            k = self.getkey()
            if is_up(k):
                sel = (sel - 1) % len(items)
            elif is_down(k):
                sel = (sel + 1) % len(items)
            elif is_enter(k):
                return sel
            elif is_esc(k) or k in ("q", "Q"):
                return -1
            elif isinstance(k, str):
                for i, (key, _, _) in enumerate(items):
                    if k.upper() == str(key).upper():
                        return i

    def main_info(self):
        fl = self.flows[self.cur]
        en = sum(1 for f in self.flows if f["enabled"])
        return [f"FLUSSO CORRENTE: {fl['name']}  [{fl['mode']} {fl['proto']} su {fl['iface']}]",
                f"VLAN {fl['vlan']}  {fl['src_ip']} -> {fl['dst_ip']}:{fl['dport']}  "
                f"@ {fl['rate'] or 'MAX'} pps",
                f"FLUSSI DEFINITI: {len(self.flows)}   ABILITATI: {en}   TEMA: {THEMES[self.theme][0]}"]

    def main(self):
        if not self.args.no_intro:
            self.intro()
        items = [
            ("1", "CONFIGURA FLUSSO CORRENTE", "Modifica VLAN, MAC, IP, porte, protocollo e velocita'"),
            ("2", "GESTIONE FLUSSI", "Aggiungi, duplica, elimina e abilita piu' flussi"),
            ("3", ">>> AVVIA TRAFFICO <<<", "Trasmette tutti i flussi abilitati con statistiche live"),
            ("4", "INTERFACCE DI RETE / VLAN", "Elenco interfacce, crea/elimina sub-interfacce VLAN"),
            ("5", "RICEVITORE (CONTATORE)", "Ascolta su una porta UDP/TCP e conta il traffico ricevuto"),
            ("6", "SALVA PROFILO", "Salva i flussi su file JSON"),
            ("7", "CARICA PROFILO", "Carica i flussi da file JSON"),
            ("8", "TEMA COLORI", "Fosfori verdi, ambra, home computer, CGA"),
            ("9", "AIUTO", "Sintassi dei campi e istruzioni"),
            ("0", "ESCI", "Torna al sistema operativo"),
        ]
        sel = 0
        while True:
            sel_new = self.menu("MENU PRINCIPALE", items, sel, banner=True, info=self.main_info)
            if sel_new == -1 or sel_new == 9:
                if self.confirm("Uscire da RETROGEN?"):
                    return
                continue
            sel = sel_new
            [lambda: self.edit_flow(self.cur), self.flow_manager, self.traffic_screen,
             self.ifaces_screen, self.receiver_screen, self.save_screen, self.load_screen,
             self.theme_screen, self.help_screen][sel]()

    # --------------------------------------------------------------- intro --
    def intro(self):
        self.scr.erase()
        self.scr.timeout(0)
        names = " ".join(iface_names())
        lines = [
            f"{PROG} BIOS v{VERSION}    (C) 1986-2026  RETRO NETWORKS",
            "",
            "MEMORY TEST ............ 640K OK",
            f"CPU .................... {platform.machine() or '?'}",
            f"PYTHON ................. {platform.python_version()}",
            f"INTERFACCE DI RETE ..... {names[:45]}",
            f"PRIVILEGI .............. {'ROOT (L2 + L3)' if is_root() else 'UTENTE (solo L3)'}",
            "PACKET ENGINE .......... OK",
            "",
            "READY.",
        ]
        skip = False
        for y, line in enumerate(lines):
            for x, ch in enumerate(line):
                self.put(1 + y, 2 + x, ch, self.A("val") if y == 0 else self.A("norm"))
                if not skip:
                    self.scr.refresh()
                    time.sleep(0.006)
                    if self.scr.getch() != -1:
                        skip = True
            if not skip:
                time.sleep(0.08)
        self.scr.timeout(500)
        blink = True
        h, w = self.scr.getmaxyx()
        while True:
            y0 = len(lines) + 3
            if h - y0 > len(BANNER) + 4:
                for i, l in enumerate(BANNER):
                    self.put(y0 + i, max(2, (w - len(BANNER[0])) // 2), l, self.A("acc"))
                y0 += len(BANNER) + 1
            t = "PREMI UN TASTO PER CONTINUARE" if blink else " " * 29
            self.put(y0 + 1, max(2, (w - 29) // 2), t, self.A("hi") if blink else self.A("norm"))
            self.scr.refresh()
            blink = not blink
            if self.scr.getch() != -1:
                break
        self.scr.timeout(-1)

    # ------------------------------------------------------- editor flusso --
    def field_value(self, fl, key, kind):
        v = fl[key]
        if kind == "bool":
            return "[X] SI" if v else "[ ] NO"
        if kind.startswith("choice"):
            return f"< {v} >"
        return str(v)

    def plan_summary(self, fl):
        try:
            p = FlowPlan(fl, resolve=False)
        except SpecError as e:
            return f"ERRORE: {e}", True
        fr = p.frame_len()
        bw = f"{p.rate * fr * 8 / 1e6:.2f} Mbit/s" if p.rate else "MAX"
        what = "Frame" if p.l2 else "Payload"
        return f"Combinazioni: {p.total:,}   {what}: {fr} byte   Banda stimata: {bw}", False

    def edit_field(self, fl, key, label, kind, step=1):
        if kind == "bool":
            fl[key] = not fl[key]
        elif kind.startswith("choice"):
            opts = CHOICES[kind.split(":")[1]]
            fl[key] = opts[(opts.index(fl[key]) + step) % len(opts)]
        elif kind == "iface":
            ipmap = iface_ipv4_map()
            names = iface_names()
            opts = [f"{n:<16} {' '.join(ipmap.get(n, [])) or '-'}" for n in names]
            opts.append("[ scrivi un nome... ]")
            cur = names.index(fl[key]) if fl[key] in names else 0
            i = self.pick("SCEGLI INTERFACCIA", opts, cur)
            if i is None:
                return
            if i < len(names):
                fl[key] = names[i]
            else:
                v = self.ask("Nome interfaccia:", fl[key])
                if v:
                    fl[key] = v
        else:
            v = self.ask(f"{label}:", fl[key])
            if v is None:
                return
            try:
                if kind == "int":
                    lo, hi = INT_FIELDS[key]
                    n = int(v)
                    if not lo <= n <= hi:
                        raise SpecError(f"{label}: valore {lo}-{hi}")
                    v = n
                elif kind == "vlan":
                    parse_int_spec(v or "0", 0, 4094, label)
                elif kind == "port":
                    parse_int_spec(v, 0, 65535, label)
                elif kind == "ip":
                    if v.lower() not in ("auto", "") or key == "dst_ip":
                        parse_ip_spec(v, label)
                elif kind == "mac":
                    if v.lower() not in ("auto", ""):
                        parse_mac(v)
                elif kind == "flags":
                    parse_tcp_flags(v)
                elif kind == "str" and not v:
                    raise SpecError("il nome non puo' essere vuoto")
            except (ValueError, SpecError) as e:
                self.say(str(e), True)
                return
            fl[key] = v
        self.say(f"{label} = {self.field_value(fl, key, kind)}")

    def edit_flow(self, idx):
        fl = self.flows[idx]
        sel = 1
        top = 0
        while True:
            if self.too_small():
                if is_esc(self.getkey()):
                    return
                continue
            h, w = self.scr.getmaxyx()
            self.frame(f"FLUSSO {idx + 1}/{len(self.flows)} - {fl['name']}",
                       "FRECCE Muovi  INVIO Modifica  SPAZIO/<-> Cambia  ESC Indietro")
            vr = h - 9
            if sel < top:
                top = sel
            if sel >= top + vr:
                top = sel - vr + 1
            if top > 0 and FIELDS[top - 1][2] == "sep" and sel - (top - 1) < vr:
                top -= 1
            l3 = fl["mode"] != "L2-raw"
            for r in range(vr):
                i = top + r
                if i >= len(FIELDS):
                    break
                key, label, kind, _ = FIELDS[i]
                y = 2 + r
                if kind == "sep":
                    self.put(y, 3, f"=== {label} " + "=" * (w - 12 - len(label)), self.A("acc"))
                    continue
                dim = l3 and key in L2_ONLY
                la = self.A("hi") if i == sel else (self.A("dim") if dim else self.A("norm"))
                self.put(y, 3, ("> " if i == sel else "  ") + label.ljust(28), la)
                val = self.field_value(fl, key, kind)
                if dim:
                    val += "   (ignorato in L3)"
                self.put(y, 34, val[: w - 37], self.A("dim") if dim else self.A("val"))
            if top > 0:
                self.put(2, w - 4, "^", self.A("acc"))
            if top + vr < len(FIELDS):
                self.put(1 + vr, w - 4, "v", self.A("acc"))
            self.put(h - 6, 2, "-" * (w - 4), self.A("norm"))
            self.put(h - 5, 3, FIELDS[sel][3], self.A("norm"))
            summ, bad = self.plan_summary(fl)
            self.put(h - 4, 3, summ, self.A("err") if bad else self.A("val"))
            if fl["mode"] == "L2-raw" and not is_root():
                self.put(h - 3, 3, "ATTENZIONE: la modalita' L2-raw richiede root", self.A("err"))
            self.scr.refresh()
            k = self.getkey()
            key, label, kind, _ = FIELDS[sel]
            if is_up(k):
                sel = (sel - 1) % len(FIELDS)
                while FIELDS[sel][2] == "sep":
                    sel = (sel - 1) % len(FIELDS)
            elif is_down(k):
                sel = (sel + 1) % len(FIELDS)
                while FIELDS[sel][2] == "sep":
                    sel = (sel + 1) % len(FIELDS)
            elif k == curses.KEY_PPAGE:
                sel = max(1, sel - vr)
                while FIELDS[sel][2] == "sep":
                    sel += 1
            elif k == curses.KEY_NPAGE:
                sel = min(len(FIELDS) - 1, sel + vr)
                while FIELDS[sel][2] == "sep":
                    sel -= 1
            elif is_enter(k) or k == " ":
                self.edit_field(fl, key, label, kind)
            elif k in (curses.KEY_LEFT, curses.KEY_RIGHT) and (kind == "bool" or kind.startswith("choice")):
                self.edit_field(fl, key, label, kind, -1 if k == curses.KEY_LEFT else 1)
            elif is_esc(k) or k in ("q", "Q"):
                return

    # ----------------------------------------------------- gestione flussi --
    def flow_manager(self):
        sel = self.cur
        while True:
            if self.too_small():
                if is_esc(self.getkey()):
                    return
                continue
            h, w = self.scr.getmaxyx()
            self.frame("GESTIONE FLUSSI",
                       "INVIO Modifica  SPAZIO On/Off  [A]ggiungi  [D]uplica  [X]Elimina  ESC")
            hdr = f"{'#':>3} {'ON':<3}{'NOME':<14}{'MOD':<4}{'PRT':<4}{'IFACE':<10}{'VLAN':<9}" \
                  f"{'SORGENTE -> DESTINAZIONE':<26}{'PPS':>6}"
            self.put(2, 2, hdr, self.A("acc"))
            self.put(3, 2, "-" * (w - 4), self.A("norm"))
            vr = h - 8
            top = max(0, sel - vr + 1)
            for r, i in enumerate(range(top, min(len(self.flows), top + vr))):
                f = self.flows[i]
                path = f"{f['src_ip']}>{f['dst_ip']}:{f['dport']}"
                vlan = f["vlan"] if f["mode"] == "L2-raw" else "-"
                row = f"{i + 1:>3} {'[X]' if f['enabled'] else '[ ]'}{f['name'][:13]:<14}" \
                      f"{f['mode'][:2]:<4}{f['proto']:<4}{f['iface'][:9]:<10}{vlan[:8]:<9}" \
                      f"{path[:25]:<26}{str(f['rate'] or 'MAX'):>6}"
                a = self.A("hi") if i == sel else (self.A("norm") if f["enabled"] else self.A("dim"))
                self.put(4 + r, 2, row.ljust(w - 4), a)
                if i == self.cur:
                    self.put(4 + r, 1, "*", self.A("acc"))
            self.put(h - 3, 3, "* = flusso corrente (menu 1).  Vengono avviati solo i flussi [X].",
                     self.A("dim"))
            self.scr.refresh()
            k = self.getkey()
            if is_up(k):
                sel = (sel - 1) % len(self.flows)
            elif is_down(k):
                sel = (sel + 1) % len(self.flows)
            elif is_enter(k):
                self.cur = sel
                self.edit_flow(sel)
            elif k == " ":
                self.flows[sel]["enabled"] = not self.flows[sel]["enabled"]
            elif k in ("a", "A"):
                self.flows.append(new_flow(len(self.flows) + 1, self.flows[sel]["iface"]))
                sel = self.cur = len(self.flows) - 1
                self.say("Nuovo flusso creato")
            elif k in ("d", "D"):
                f = dict(self.flows[sel])
                f["name"] = (f["name"] + "-copia")[:30]
                self.flows.insert(sel + 1, f)
                sel = self.cur = sel + 1
                self.say("Flusso duplicato")
            elif k in ("x", "X", curses.KEY_DC):
                if len(self.flows) == 1:
                    self.say("Deve esistere almeno un flusso", True)
                elif self.confirm(f"Eliminare il flusso '{self.flows[sel]['name']}'?"):
                    del self.flows[sel]
                    sel = min(sel, len(self.flows) - 1)
                    self.cur = min(self.cur, len(self.flows) - 1)
            elif is_esc(k) or k in ("q", "Q"):
                return

    # --------------------------------------------------- schermata traffico --
    def draw_graph(self, y, x, gh, gw, hist):
        data = list(hist)[-gw:]
        peak = max(data) if data else 0
        top = peak if peak > 0 else 1
        blocks = " ▁▂▃▄▅▆▇█" if self.utf8 else None
        for c, v in enumerate(data):
            hh = v / top * gh
            full, frac = int(hh), hh - int(hh)
            for r in range(gh):
                yy = y + gh - 1 - r
                if r < full:
                    ch = "█" if self.utf8 else "#"
                elif r == full and frac > 0.05:
                    ch = blocks[max(1, int(frac * 8))] if blocks else ("#" if frac > 0.5 else ".")
                else:
                    ch = None
                if ch:
                    self.put(yy, x + c, ch, self.A("val"))
        return peak

    def stats_loop(self, title, workers, describe, graph_label):
        """Loop comune per trasmissione e ricezione."""
        hist = deque(maxlen=400)
        last_t = time.perf_counter()
        last = [(w.pkts, w.bytes) for w in workers]
        rates = [(0.0, 0.0)] * len(workers)
        t0 = time.time()
        stop_req = False
        self.scr.timeout(250)
        try:
            while True:
                now = time.perf_counter()
                if now - last_t >= 0.5:
                    dt = now - last_t
                    cur = [(w.pkts, w.bytes) for w in workers]
                    rates = [((c[0] - l[0]) / dt, (c[1] - l[1]) * 8 / dt / 1e6) for c, l in zip(cur, last)]
                    last, last_t = cur, now
                    if not all(w.done for w in workers):
                        hist.append(sum(r[1] for r in rates))
                all_done = all(w.done for w in workers)
                if all_done:
                    rates = [(0.0, 0.0)] * len(workers)
                h, w = self.scr.getmaxyx()
                if h < 24 or w < 80:
                    self.too_small()
                else:
                    self.frame(title, "ESC/S Ferma" if not all_done else "PREMI UN TASTO PER TORNARE AL MENU")
                    if all_done:
                        st, a = "*** COMPLETATO ***", self.A("hi")
                    elif stop_req:
                        st, a = "ARRESTO IN CORSO...", self.A("err")
                    else:
                        st, a = ">>> TRASMISSIONE IN CORSO <<<" if title.startswith("TRA") else \
                            ">>> IN ASCOLTO <<<", self.A("hi") | curses.A_BLINK
                    self.put(2, 3, st, a)
                    self.put(2, w - 20, f"TEMPO {hms(time.time() - t0)}", self.A("val"))
                    self.put(4, 2, f"{'FLUSSO':<13}{'MODO':<5}{'PROT':<5}{'PACCHETTI':>12}{'BYTE':>10}"
                                   f"{'PPS':>10}{'MBIT/S':>9}{'ERR':>6}  {'STATO':<7}", self.A("acc"))
                    self.put(5, 2, "-" * (w - 4), self.A("norm"))
                    maxrows = min(len(workers), max(1, h - 21))
                    tp = tb = te = 0
                    for i, wk in enumerate(workers):
                        tp, tb, te = tp + wk.pkts, tb + wk.bytes, te + wk.errors
                        if i >= maxrows:
                            continue
                        name, mode, proto = describe(wk)
                        pps, mbps = rates[i]
                        row = f"{name[:12]:<13}{mode:<5}{proto:<5}{wk.pkts:>12,}{human(wk.bytes, 'B'):>10}" \
                              f"{human(pps):>10}{mbps:>9.2f}{wk.errors:>6}  {wk.status:<7}"
                        self.put(6 + i, 2, row, self.A("err") if wk.status == "ERRORE" else self.A("norm"))
                    y = 6 + maxrows
                    if len(workers) > maxrows:
                        self.put(y, 2, f"... altri {len(workers) - maxrows} flussi", self.A("dim"))
                        y += 1
                    self.put(y, 2, "-" * (w - 4), self.A("norm"))
                    tot = f"{'TOTALE':<23}{tp:>12,}{human(tb, 'B'):>10}{human(sum(r[0] for r in rates)):>10}" \
                          f"{sum(r[1] for r in rates):>9.2f}{te:>6}"
                    self.put(y + 1, 2, tot, self.A("val"))
                    gy = y + 3
                    gh = h - gy - 5
                    if gh >= 3:
                        peak = max(hist) if hist else 0
                        self.put(gy, 3, f"{graph_label} - picco {peak:.2f} Mbit/s", self.A("acc"))
                        self.put(gy + 1, 2, "+" + "-" * (w - 6) + "+", self.A("norm"))
                        for r in range(gh):
                            self.put(gy + 2 + r, 2, "|", self.A("norm"))
                            self.put(gy + 2 + r, w - 4, "|", self.A("norm"))
                        self.put(gy + 2 + gh, 2, "+" + "-" * (w - 6) + "+", self.A("norm"))
                        self.draw_graph(gy + 2, 3, gh, w - 7, hist)
                    errs = [(describe(wk)[0], wk.last_error) for wk in workers if wk.last_error]
                    if errs:
                        self.put(h - 3, 3, f"ULTIMO ERRORE [{errs[-1][0]}]: {errs[-1][1]}"[: w - 6], self.A("err"))
                    extra = getattr(workers[0], "peers", None)
                    if extra is not None:
                        self.put(h - 3, 3, f"MITTENTI: {', '.join(sorted(extra))[: w - 20] or '-'}", self.A("val"))
                    self.scr.refresh()
                k = self.getkey()
                if all_done and k not in (None, curses.KEY_RESIZE):
                    return
                if not all_done and (is_esc(k) or k in ("s", "S", "q", "Q")):
                    stop_req = True
                    for wk in workers:
                        wk.stop_ev.set()
        finally:
            for wk in workers:
                wk.stop_ev.set()
            for wk in workers:
                wk.join(timeout=5)
            self.scr.timeout(-1)

    def traffic_screen(self):
        flows = [f for f in self.flows if f["enabled"]]
        if not flows:
            self.message("ATTENZIONE", "Nessun flusso abilitato.", True)
            return
        errs = []
        for f in flows:
            try:
                FlowPlan(f)
            except SpecError as e:
                errs.append(f"{f['name']}: {e}")
        if errs:
            self.message("CONFIGURAZIONE NON VALIDA", errs, True)
            return
        if any(f["mode"] == "L2-raw" for f in flows) and not is_root():
            if not self.confirm("La modalita' L2-raw richiede root (CAP_NET_RAW).\nContinuare comunque?"):
                return
        stop = threading.Event()
        runners = [FlowRunner(dict(f), stop) for f in flows]
        for r in runners:
            r.start()
        self.stats_loop("TRASMISSIONE", runners,
                        lambda r: (r.fl["name"], r.fl["mode"][:2], r.fl["proto"]),
                        "BANDA TOTALE TRASMESSA")

    # ---------------------------------------------------------- ricevitore --
    def receiver_screen(self):
        i = self.pick("PROTOCOLLO DA RICEVERE", ["UDP", "TCP"], 0)
        if i is None:
            return
        proto = ["UDP", "TCP"][i]
        port = self.ask("Porta di ascolto:", self.flows[self.cur]["dport"].split(",")[0].split("-")[0])
        if port is None:
            return
        bind = self.ask("IP di ascolto (0.0.0.0 = tutti):", "0.0.0.0")
        if bind is None:
            return
        try:
            port = int(port)
            if not 1 <= port <= 65535:
                raise ValueError
            ipaddress.IPv4Address(bind)
        except ValueError:
            self.message("ERRORE", "Porta o indirizzo non validi.", True)
            return
        rx = Receiver(proto, bind, port, threading.Event())
        rx.start()
        self.stats_loop(f"RICEVITORE {proto} {bind}:{port}", [rx],
                        lambda r: (f"rx-{r.port}", "RX", r.proto), "BANDA RICEVUTA")

    # ----------------------------------------------------------- interfacce --
    def ifaces_screen(self):
        sel = 0
        infos = None
        while True:
            if infos is None:
                ipmap = iface_ipv4_map()
                infos = [iface_info(n, ipmap) for n in iface_names()]
                sel = min(sel, max(0, len(infos) - 1))
            if self.too_small():
                if is_esc(self.getkey()):
                    return
                continue
            h, w = self.scr.getmaxyx()
            self.frame("INTERFACCE DI RETE / VLAN",
                       "INVIO Usa  [N]uova VLAN  [X]Elimina  [I]P  [U]p/Down  [R]icarica  ESC")
            self.put(2, 2, f"  {'INTERFACCIA':<18}{'TIPO':<6}{'STATO':<9}{'MTU':<7}{'MAC':<19}IPv4",
                     self.A("acc"))
            self.put(3, 2, "-" * (w - 4), self.A("norm"))
            for r, inf in enumerate(infos[: h - 10]):
                row = f"  {inf['name'][:17]:<18}{'VLAN' if inf['vlan'] else 'ETH':<6}{inf['state'][:8]:<9}" \
                      f"{inf['mtu']:<7}{inf['mac']:<19}{' '.join(inf['ips']) or '-'}"
                a = self.A("hi") if r == sel else self.A("norm")
                self.put(4 + r, 2, row.ljust(w - 4), a)
            self.put(h - 4, 3, f"Interfaccia del flusso corrente: {self.flows[self.cur]['iface']}", self.A("val"))
            self.put(h - 3, 3, "Le operazioni usano il comando 'ip' (su Alpine: apk add iproute2).",
                     self.A("dim"))
            self.scr.refresh()
            k = self.getkey()
            inf = infos[sel] if infos else None
            if is_up(k) and infos:
                sel = (sel - 1) % len(infos)
            elif is_down(k) and infos:
                sel = (sel + 1) % len(infos)
            elif is_enter(k) and inf:
                self.flows[self.cur]["iface"] = inf["name"]
                self.say(f"Interfaccia {inf['name']} assegnata al flusso '{self.flows[self.cur]['name']}'")
            elif k in ("r", "R"):
                infos = None
            elif k in ("n", "N"):
                self.create_vlan(inf["name"] if inf and not inf["vlan"] else default_iface())
                infos = None
            elif k in ("x", "X") and inf:
                if not inf["vlan"]:
                    self.say("Si possono eliminare solo sub-interfacce VLAN", True)
                elif self.confirm(f"Eliminare l'interfaccia {inf['name']}?"):
                    ok, out = run_cmd(["ip", "link", "del", inf["name"]])
                    self.say(f"{inf['name']} eliminata" if ok else f"Errore: {out}", not ok)
                    infos = None
            elif k in ("i", "I") and inf:
                v = self.ask(f"Indirizzo IPv4/prefisso da aggiungere a {inf['name']}:", "192.168.100.10/24")
                if v:
                    ok, out = run_cmd(["ip", "addr", "add", v, "dev", inf["name"]])
                    self.say(f"{v} aggiunto a {inf['name']}" if ok else f"Errore: {out}", not ok)
                    infos = None
            elif k in ("u", "U") and inf:
                state = "down" if inf["state"] == "UP" else "up"
                ok, out = run_cmd(["ip", "link", "set", inf["name"], state])
                self.say(f"{inf['name']} {state}" if ok else f"Errore: {out}", not ok)
                infos = None
            elif is_esc(k) or k in ("q", "Q"):
                return

    def create_vlan(self, parent):
        parent = self.ask("Interfaccia fisica (parent):", parent)
        if not parent:
            return
        vid = self.ask("VLAN ID (1-4094):", "100")
        if not vid:
            return
        try:
            vid_n = int(vid)
            if not 1 <= vid_n <= 4094:
                raise ValueError
        except ValueError:
            self.say("VLAN ID non valido", True)
            return
        name = self.ask("Nome sub-interfaccia:", f"{parent}.{vid_n}"[:15])
        if not name:
            return
        cidr = self.ask("IPv4/prefisso (vuoto = nessuno):", f"192.168.{vid_n % 256}.10/24")
        if cidr is None:
            return
        steps = [["ip", "link", "add", "link", parent, "name", name, "type", "vlan", "id", str(vid_n)],
                 ["ip", "link", "set", name, "up"]]
        if cidr:
            steps.append(["ip", "addr", "add", cidr, "dev", name])
        for cmd in steps:
            ok, out = run_cmd(cmd)
            if not ok:
                self.message("ERRORE", [" ".join(cmd), "", out or "comando fallito",
                                        "", "Suggerimento: modprobe 8021q ; apk add iproute2"], True)
                return
        if self.confirm(f"VLAN {name} creata.\nUsarla come interfaccia del flusso corrente?"):
            fl = self.flows[self.cur]
            fl["iface"] = name
            if fl["mode"] == "L2-raw":
                fl["vlan"] = "0"     # il tag lo aggiunge gia' il kernel
            self.say(f"Flusso '{fl['name']}' ora usa {name}")

    # -------------------------------------------------------------- profili --
    def save_screen(self):
        name = self.ask(f"Nome profilo (salvato in {PROFILE_DIR}):", "default")
        if not name:
            return
        path = profile_path(name)
        if os.path.exists(path) and not self.confirm(f"Sovrascrivere {os.path.basename(path)}?"):
            return
        try:
            save_profile(path, self.flows, self.theme)
            self.say(f"Profilo salvato: {path}")
        except OSError as e:
            self.say(f"Errore salvataggio: {e}", True)

    def load_screen(self):
        try:
            files = sorted(f for f in os.listdir(PROFILE_DIR) if f.endswith(".json"))
        except OSError:
            files = []
        opts = files + ["[ percorso manuale... ]"]
        i = self.pick("CARICA PROFILO", opts)
        if i is None:
            return
        path = os.path.join(PROFILE_DIR, files[i]) if i < len(files) else self.ask("Percorso file JSON:", "")
        if not path:
            return
        try:
            self.flows, self.theme = load_profile(path)
            self.theme %= len(THEMES)
            self.cur = 0
            self.apply_theme()
            self.say(f"Caricati {len(self.flows)} flussi da {os.path.basename(path)}")
        except (OSError, ValueError) as e:
            self.say(f"Errore caricamento: {e}", True)

    def theme_screen(self):
        i = self.pick("TEMA COLORI", [t[0] for t in THEMES], self.theme)
        if i is not None:
            self.theme = i
            self.apply_theme()
            self.say(f"Tema: {THEMES[i][0]}")

    def help_screen(self):
        top = 0
        while True:
            h, w = self.scr.getmaxyx()
            self.frame("AIUTO", "FRECCE/PGSU/PGGIU Scorri  ESC Indietro")
            vr = h - 4
            for r, line in enumerate(HELP[top: top + vr]):
                self.put(2 + r, 3, line, self.A("acc") if line.startswith("==") else self.A("norm"))
            self.scr.refresh()
            k = self.getkey()
            mx = max(0, len(HELP) - vr)
            if is_up(k):
                top = max(0, top - 1)
            elif is_down(k):
                top = min(mx, top + 1)
            elif k == curses.KEY_PPAGE:
                top = max(0, top - vr)
            elif k == curses.KEY_NPAGE:
                top = min(mx, top + vr)
            elif k is not None and k != curses.KEY_RESIZE:
                return


# =============================================================================
#  MODALITA' SENZA INTERFACCIA
# =============================================================================

def headless(path, duration):
    flows, _ = load_profile(path)
    flows = [f for f in flows if f["enabled"]]
    if duration:
        for f in flows:
            f["duration"] = duration
    for f in flows:
        FlowPlan(f)                       # valida prima di partire
    stop = threading.Event()
    runners = [FlowRunner(f, stop) for f in flows]
    for r in runners:
        r.start()
    print(f"{PROG} {VERSION}: {len(runners)} flussi avviati (Ctrl-C per fermare)")
    last = (time.perf_counter(), 0, 0)
    try:
        while not all(r.done for r in runners):
            time.sleep(1)
            now = time.perf_counter()
            p, b = sum(r.pkts for r in runners), sum(r.bytes for r in runners)
            dt = now - last[0]
            print(f"[{hms(runners[0].elapsed())}] pkt={p:,} byte={human(b, 'B')} "
                  f"pps={human((p - last[1]) / dt)} Mbit/s={(b - last[2]) * 8 / dt / 1e6:.2f} "
                  f"err={sum(r.errors for r in runners)}", flush=True)
            last = (now, p, b)
    except KeyboardInterrupt:
        stop.set()
    for r in runners:
        r.join(timeout=5)
        print(f"  {r.fl['name']}: {r.status} pkt={r.pkts:,} byte={r.bytes:,} err={r.errors}"
              + (f" ultimo errore: {r.last_error}" if r.last_error else ""))
    return 0 if all(r.status != "ERRORE" for r in runners) else 1


def main():
    ap = argparse.ArgumentParser(description=f"{PROG} - generatore di traffico TCP/UDP su VLAN (stile anni '80)")
    ap.add_argument("--profile", help="profilo JSON da caricare all'avvio")
    ap.add_argument("--run", metavar="PROFILO", help="avvia i flussi del profilo senza interfaccia grafica")
    ap.add_argument("--duration", type=int, default=0, help="con --run: durata in secondi")
    ap.add_argument("--list-ifaces", action="store_true", help="elenca le interfacce ed esce")
    ap.add_argument("--theme", type=int, default=0, help="tema colori 0-3")
    ap.add_argument("--no-intro", action="store_true", help="salta la schermata di avvio")
    ap.add_argument("--ascii", action="store_true", help="solo caratteri ASCII (console senza UTF-8)")
    args = ap.parse_args()

    if args.list_ifaces:
        ipmap = iface_ipv4_map()
        for n in iface_names():
            i = iface_info(n, ipmap)
            print(f"{n:<16} {'VLAN' if i['vlan'] else 'ETH':<5} {i['state']:<8} {i['mac']:<18} "
                  f"{' '.join(i['ips'])}")
        return 0
    if args.run:
        try:
            return headless(profile_path(args.run), args.duration)
        except (OSError, ValueError) as e:
            print(f"errore: {e}", file=sys.stderr)
            return 2

    if not HAVE_CURSES:
        print("errore: il modulo curses non e' disponibile: usa --run PROFILO (senza interfaccia)", file=sys.stderr)
        return 2
    locale.setlocale(locale.LC_ALL, "")
    os.environ.setdefault("ESCDELAY", "25")
    curses.wrapper(lambda scr: App(scr, args).main())
    return 0


if __name__ == "__main__":
    sys.exit(main())
