#!/usr/bin/env python3
"""Genera la variante PCE del lab Smart-Grid a partire da network.yaml e saved-configs/.

  network.pce.yaml     (accanto a network.yaml: containerlab risolve i percorsi relativi da lì)
  pce/configs/<nodo>.cfg   configurazione dei router coinvolti = saved-configs + blocchi PCE

Non modifica network.yaml né saved-configs/: il lab senza PCE resta quello di prima.
Uso:  python3 pce/build.py
"""
import os
import re
import sys
import yaml

HERE = os.path.dirname(os.path.abspath(__file__))
DEMO = os.path.dirname(HERE)

PCE_LAN = "192.168.90"                      # 192.168.90.0/24, rete in-band del PCE
POLA_IP, PCC_PEER = f"{PCE_LAN}.10", f"{PCE_LAN}.10"
CORE_IFACE = {"dc1": f"{PCE_LAN}.1", "dc2": f"{PCE_LAN}.2"}     # router collegati al bridge
SYSTEM_IP = {"dc1": "10.0.0.1", "dc2": "10.0.0.2", "SR1-ACC1": "100.0.0.1", "SR1-ACC2": "100.0.0.2",
             "ACCESS1-1": "100.10.0.1", "ACCESS1-2": "100.10.0.2", "ACCESS1-3": "100.10.0.3"}
PCC_NODES = list(SYSTEM_IP)                  # Fase 2: tutti e 7 i router sono PCC
BGPLS_NODES = ["dc1"]                        # speaker BGP-LS: UNO solo, Pola accetta una sola path per NLRI (vedi PHASE_2.md)
GOBGP_IP = f"{PCE_LAN}.11"
MULTITOOL = "ghcr.io/srl-labs/network-multitool:latest"
BGPLS_ID = 1                                  # bgp-ls-identifier del dominio IS-IS


def blk(indent, text):
    pad = " " * indent
    return "".join((pad + l if l.strip() else l) + "\n" for l in text.strip("\n").split("\n"))


def crlf(block):
    return block.replace("\r\n", "\n").replace("\n", "\r\n")   # le configurazioni di SR OS sono CRLF


def insert_after(lines, pattern, block, what):
    for i, l in enumerate(lines):
        if re.match(pattern, l.rstrip("\r\n")):
            return lines[: i + 1] + crlf(block).splitlines(keepends=True) + lines[i + 1:]
    sys.exit(f"build.py: non trovo «{what}» in {pattern}")


def insert_before(lines, pattern, block, what):
    for i, l in enumerate(lines):
        if re.match(pattern, l.rstrip("\r\n")):
            return lines[:i] + crlf(block).splitlines(keepends=True) + lines[i:]
    sys.exit(f"build.py: non trovo «{what}» in {pattern}")


def router_config(node):
    src = os.path.join(DEMO, "saved-configs", f"{node}.cfg")
    lines = open(src, newline="").read().splitlines(keepends=True)
    lines.insert(0, f"# PCE: configurazione generata da pce/build.py da saved-configs/{node}.cfg. Non modificare a mano.\r\n")
    if node in CORE_IFACE:
        lines = insert_before(lines, r"^    router \"Base\" \{$", blk(4, """
port 1/1/c4 {
    admin-state enable
    connector {
        breakout c1-10g
    }
}
port 1/1/c4/1 {
    admin-state enable
}"""), "router Base")
        lines = insert_after(lines, r"^    router \"Base\" \{$", blk(8, f"""
interface "TO-PCE" {{
    admin-state enable
    port 1/1/c4/1
    ipv4 {{
        primary {{
            address {CORE_IFACE[node]}
            prefix-length 24
        }}
    }}
}}"""), "router Base")
        lines = insert_after(lines, r"^        isis 1 \{$", blk(12, """
interface "TO-PCE" {
    admin-state enable
    passive true
}"""), "isis 1")
    if node in BGPLS_NODES:
        lines = insert_after(lines, r"^        bgp \{$", blk(12, f"""
link-state-route-export true
link-state-route-import true
group "PCE" {{
    admin-state enable
    family {{
        bgp-ls true
    }}
}}
neighbor "{GOBGP_IP}" {{
    admin-state enable
    group "PCE"
    local-address {SYSTEM_IP[node]}
    peer-as 65000
}}"""), "bgp")
        lines = insert_after(lines, r"^        isis 1 \{$", blk(12, f"""
database-export {{
    bgp-ls-identifier {{
        value {BGPLS_ID}
    }}
}}"""), "isis 1")
    if node in PCC_NODES:
        lines = insert_after(lines, r"^    router \"Base\" \{$", blk(8, f"""
pcep {{
    pcc {{
        admin-state enable
        local-address {SYSTEM_IP[node]}
        peer {PCC_PEER} {{
            admin-state enable
            route-preference inband
        }}
    }}
}}"""), "router Base")
        lines = insert_after(lines, r"^        mpls \{$", blk(12, """
path "pce-default" {
    admin-state enable
}
lsp-template "pce-init-sr" {
    admin-state enable
    type p2p-sr-te-pce-init
    default-path "pce-default"
    template-id default
    max-sr-labels {
        label-stack-size 5
        additional-frr-labels 3
    }
}
pce-report {
    sr-te true
}
pce-init-lsp {
    sr-te {
        admin-state enable
    }
}"""), "mpls")
    return "".join(lines)


def main():
    topo = yaml.safe_load(open(os.path.join(DEMO, "network.yaml")))
    nodes = topo["topology"]["nodes"]
    changed = sorted(set(CORE_IFACE) | set(PCC_NODES) | set(BGPLS_NODES))
    os.makedirs(os.path.join(HERE, "configs"), exist_ok=True)
    for n in changed:
        with open(os.path.join(HERE, "configs", f"{n}.cfg"), "w", newline="") as f:
            f.write(router_config(n))
        nodes[n]["startup-config"] = f"pce/configs/{n}.cfg"

    nodes["pce-sw"] = {
        "kind": "linux", "image": MULTITOOL, "mgmt-ipv4": "192.168.30.40",
        "exec": ["ip link add name br0 type bridge", "ip link set br0 up",
                 "ip link set eth1 master br0", "ip link set eth1 up",
                 "ip link set eth2 master br0", "ip link set eth2 up",
                 "ip link set eth3 master br0", "ip link set eth3 up",
                 "ip link set eth4 master br0", "ip link set eth4 up"]}
    nodes["pola"] = {
        "kind": "linux", "image": "smartgrid/pola:local", "mgmt-ipv4": "192.168.30.41",
        "binds": ["./pce/pola/polad.yaml:/pola/polad.yaml:ro", "./pce/pola/policies:/pola/policies:ro"],
        "exec": [f"ip addr add {POLA_IP}/24 dev eth1", "ip link set eth1 up",
                 f"ip route add 10.0.0.0/8 via {CORE_IFACE['dc1']}",
                 f"ip route add 100.0.0.0/8 via {CORE_IFACE['dc1']}"]}
    nodes["gobgp"] = {
        "kind": "linux", "image": "smartgrid/gobgp:local", "mgmt-ipv4": "192.168.30.42",
        "binds": ["./pce/gobgp/gobgpd.yaml:/gobgpd.yaml:ro"],
        "exec": [f"ip addr add {GOBGP_IP}/24 dev eth1", "ip link set eth1 up",
                 f"ip route add 10.0.0.0/8 via {CORE_IFACE['dc1']}",
                 f"ip route add 100.0.0.0/8 via {CORE_IFACE['dc1']}"]}
    topo["topology"]["links"] += [
        {"endpoints": ["dc1:1/1/c4/1", "pce-sw:eth1"]},
        {"endpoints": ["dc2:1/1/c4/1", "pce-sw:eth2"]},
        {"endpoints": ["pola:eth1", "pce-sw:eth3"]},
        {"endpoints": ["gobgp:eth1", "pce-sw:eth4"]}]
    out = os.path.join(DEMO, "network.pce.yaml")
    with open(out, "w") as f:
        f.write("# GENERATO da pce/build.py da network.yaml: non modificare a mano.\n"
                "# Lab con PCE (Pola + bridge in-band). Il lab senza PCE resta network.yaml.\n")
        yaml.safe_dump(topo, f, sort_keys=False, width=1000, allow_unicode=True)
    print(f"scritti {out} e pce/configs/{{{','.join(changed)}}}.cfg")


if __name__ == "__main__":
    main()
