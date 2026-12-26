# Smart-Grid IP/MPLS Lab

[Italiano](README.md) · **English**

A Nokia SR OS IP/MPLS network (7 SR-SIM routers in containerlab) that carries **IEC 61850 GOOSE teleprotection** and an **IEC 60870-5-104 SCADA** channel, with gNMI telemetry, a web dashboard and an AI agent that handles failures.

_Updated on 10 December 2026._

**Getting started:** `./lab.sh` (a menu to choose and start the standard lab, the lab with PCE, or the lab with PCE + L2 services; see [§10](#10-start-stop-recovery)).

## Purpose of the lab

The lab is meant to **explain how a Smart Grid works**: what its elements are, how they talk to each other, and why an **IP/MPLS network** is the medium that carries their **signalling and control flows**. It is not a real power grid: the electrical part is simulated in the dashboard. The telecommunication part, on the other hand, is real: Nokia SR OS routers, network protocols and industrial protocols are the ones used in the field.

### The Smart Grid in brief

A traditional power grid carries energy in one direction only, from power plants to consumers, and is supervised with few measurements. A **Smart Grid** adds a **communication network** to the power grid: devices measure, exchange information and receive commands, so the grid can be observed and controlled in real time. It can also protect itself when a fault occurs.

| Smart Grid element | What it does | In the lab |
|---|---|---|
| **Generation** (power plants, renewable plants) | produces the energy | simulated in the dashboard (4 power plants, turbines) |
| **Transmission and distribution** (lines, substations, feeders) | carries the energy to the loads | simulated in the dashboard (substations, lines, city) |
| **Field protection and control devices** (protection relays, IEDs, RTUs) | measure, open the breakers on a fault, execute remote commands | containers `RTU1` and `RTU2`, one at each end of a line |
| **Control centre** (SCADA) | supervises the grid, collects measurements and states, sends commands | container `SCADA`, connected to the core routers (data centre) |
| **Telecommunication network** | connects field devices, substations and the control centre | 7 Nokia SR-SIM routers: access, aggregation, core |

### The flows the network must carry

The Smart Grid elements generate traffic with very different needs. In the lab each flow has its own network service:

| Flow | Between | Protocol | Requirement | IP/MPLS service in the lab |
|---|---|---|---|---|
| **Teleprotection** | RTU1 ↔ RTU2 (the two ends of the protected line) | IEC 61850 GOOSE | a delay of a few milliseconds, constant and predictable; no loss; immediate recovery after a network failure | VPLS 100 (L2) over minimum-delay SR-TE LSPs, Flex-Algo 128 on delay, TI-LFA |
| **Telecontrol** | SCADA centre ↔ RTU1 | IEC 60870-5-104 | reliability and continuity rather than speed; a backup path to the control centre | VPRN 200 (L3VPN) with two gateways (dc1, dc2) and failover |
| **Dedicated L2 services** | RTU1 ↔ RTU2 over 802.1Q VLANs | tagged traffic (e.g. VLAN 200) | a path chosen and guaranteed by a central controller | EVPN over LSPs computed by the PCE (§14) |
| **Telemetry and management** | routers → monitoring platform | gNMI | continuous visibility of the network state | gnmic → Prometheus → Grafana, dashboard |

### What the IP/MPLS network adds

```
  CONTROL CENTRE               IP/MPLS NETWORK (SR OS)                     FIELD (substations)
  ┌────────┐   VPRN 200   ┌─────────┬────────────┬──────────────┐   VPLS 100 / EVPN   ┌──────┐
  │ SCADA  │══ IEC 104 ══►│  core   │ aggregation│    access    │◄══ GOOSE ══════════►│ RTU1 │
  └────────┘              │ dc1 dc2 │ SR1-ACC1/2 │ ACCESS1-1/2/3│                     │ RTU2 │
                          └─────────┴────────────┴──────────────┘                     └──────┘
                IS-IS + Segment Routing · TI-LFA · Flex-Algo · SR-TE · PCE · gNMI
```

- **Separation:** each flow travels in its own service (VPLS, VPRN, EVPN). Protection and telecontrol do not mix and do not interfere with each other.
- **Determinism:** with Segment Routing, Flex-Algo on delay and SR-TE LSPs, teleprotection follows the minimum-delay path rather than the "shortest" one. The PCE (§14) can enforce constrained paths, for example disjoint or symmetric ones.
- **Resilience:** TI-LFA moves the traffic to the backup path in tens of milliseconds; SCADA has two gateways and failover.
- **Observability:** gNMI telemetry and the dashboard show in real time how a network event (a failed link, a growing delay) affects the power grid and the protection.

### What you can do in the lab

- Watch teleprotection in operation: the GOOSE heartbeat, a **trip** command on one RTU that is repeated on the other (intertripping).
- Fail a link or isolate a node and watch the network recover (TI-LFA, backup LSPs) and the effect on protection and SCADA.
- Increase the delay of a link and watch teleprotection move to the faster path; let the **Agentic IP Lab** diagnose and fix the fault (§9).
- With the PCE variant: create low-latency, disjoint or symmetric paths and run the guided scenarios (§14).
- Create new L2 services (VPLS or EVPN, dedicated VLANs) between the substations from the dashboard (§14).

## Contents
- [Purpose of the lab](#purpose-of-the-lab)
1. [What's in it](#1-whats-in-it)
2. [Addresses and access](#2-addresses-and-access)
3. [Topology](#3-topology)
4. [Network: control plane and services](#4-network-control-plane-and-services)
5. [Application hosts: RTUs and SCADA](#5-application-hosts-rtus-and-scada)
6. [Telemetry](#6-telemetry)
7. [Smart Grid Dashboard](#7-smart-grid-dashboard)
8. [Background traffic RTU1 ↔ RTU2](#8-background-traffic-rtu1--rtu2)
9. [Agentic IP Lab](#9-agentic-ip-lab)
10. [Start, stop, recovery](#10-start-stop-recovery)
11. [Limits and known issues](#11-limits-and-known-issues)
12. [Common problems](#12-common-problems)
13. [Folder structure](#13-folder-structure)
14. [PCE (variant with Pola)](#14-pce-variant-with-pola)

> The other documents of the project (`docs/pce/`, `services/README.md`, `agentic-ip-lab/README.md`) are in Italian; the dashboard README (`SmartGrid-Nokia-Dashboard/README.md`) is in English.

---

## 1. What's in it

| Layer | Component | Where |
|---|---|---|
| Network | 7 Nokia SR-SIM `25.10.R1` routers (7750 SR-1 type) | containers `dc1`, `dc2`, `SR1-ACC1`, `SR1-ACC2`, `ACCESS1-1/2/3` |
| Devices | `RTU1`, `RTU2` (teleprotection) and `SCADA` | Linux containers (`network-multitool`) |
| Telemetry | `gnmic` → `prometheus` → `grafana`, plus `gnmi-relay` | containers |
| Application | **Smart Grid Dashboard** (power grid simulation + live lab state) | `SmartGrid-Nokia-Dashboard/` |
| Application | **Agentic IP Lab** (AI agent, digital twin, failures injected on the lab) | `agentic-ip-lab/` |

Lab definition: [`SMART-GRID-DEMO/network.yaml`](SMART-GRID-DEMO/network.yaml) (name `Smart-Grid`, `prefix: ""`, so the containers carry the bare node name).

## 2. Addresses and access

| What | Address | Notes |
|---|---|---|
| Smart Grid Dashboard | http://<SERVER-IP>:3000/smart-grid.html | `node ping-service.js` (folder `SmartGrid-Nokia-Dashboard`) |
| Project Home · Agentic IP Lab | http://<SERVER-IP>:3100 (Home) · http://<SERVER-IP>:3100/lab (Agentic IP Lab) | `node server.js` in `agentic-ip-lab/`; `PORT=3110` to use another port |
| Grafana | http://<SERVER-IP>:3001 | user `admin` / `NokiaSros1!`; anonymous read-only access; home: *SmartGrid Nokia SR-OS — MPLS Telemetry* |
| Prometheus | http://<SERVER-IP>:9090 | 7-day retention |
| gnmic (metrics) | http://<SERVER-IP>:9804/metrics | Prometheus exporter |
| gNMI on router `dc1` | `<SERVER-IP>:57400` | via `gnmi-relay` (socat → `192.168.30.2:57400`) |
| Routers (SSH / gNMI) | `192.168.30.x` | user `admin` / `NokiaSros1!`; gNMI on 57400 **without TLS** (`--insecure`) |

Management network: `smart_grid_lab_mgmt` `192.168.30.0/24`.

| Node | Mgmt | | Node | Mgmt |
|---|---|---|---|---|
| dc1 | 192.168.30.2 | | RTU1 | 192.168.30.6 |
| dc2 | 192.168.30.3 | | RTU2 | 192.168.30.7 |
| SR1-ACC1 | 192.168.30.4 | | gnmic | 192.168.30.10 |
| SR1-ACC2 | 192.168.30.5 | | gnmi-relay | 192.168.30.20 |
| ACCESS1-1 | 192.168.30.11 | | prometheus | 192.168.30.30 |
| ACCESS1-2 | 192.168.30.12 | | grafana | 192.168.30.31 |
| ACCESS1-3 | 192.168.30.13 | | SCADA | 192.168.30.50 |

The IPs are **fixed** (`mgmt-ipv4` in `network.yaml`): they do not change on restart.

Examples:
```bash
ssh admin@192.168.30.11                                   # MD-CLI of ACCESS1-1
gnmic -a 192.168.30.2:57400 -u admin -p 'NokiaSros1!' --insecure -e json_ietf \
      get --path '/state/system/oper-name'
```
Port 8850 of the RTUs is not reachable from the host: use `docker exec <RTU> wget -qO- http://localhost:8850/...` (as the dashboard does).

## 3. Topology

```
                          SCADA  (eth2 primary → dc2, eth1 backup → dc1)
                         ┌──────┴──────┐
              dc1 ──────────── L8 ──────────── dc2          CORE          10.0.0.1 / 10.0.0.2
               │                                │
               L1                               L2
               │                                │
          SR1-ACC1 ──────────── L7 ──────── SR1-ACC2        AGGREGATION   100.0.0.1 / 100.0.0.2
               │                                │
               L5                               L6
               │                                │
          ACCESS1-1 ──L3── ACCESS1-2 ──L4── ACCESS1-3       ACCESS        100.10.0.1 / .2 / .3
             │  │                               │  │
           RTU1 (eth1 TP, eth2 SCADA)         RTU2 (eth1 TP, eth2 SCADA)
```

### Routers

| Router | System IP | Node-SID | Role |
|---|---|---|---|
| dc1 | 10.0.0.1 | 20001 | core / data centre; SCADA VPRN gateway |
| dc2 | 10.0.0.2 | 20002 | core / data centre; SCADA VPRN gateway |
| SR1-ACC1 | 100.0.0.1 | 20003 | aggregation |
| SR1-ACC2 | 100.0.0.2 | 20004 (added on 1 December 2026) | aggregation |
| ACCESS1-1 | 100.10.0.1 | 20010 | access: RTU1, VPLS 100, VPRN 200 |
| ACCESS1-2 | 100.10.0.2 | 20011 | access (transit) |
| ACCESS1-3 | 100.10.0.3 | 20013 | access: RTU2, VPLS 100 |

### Links between routers (all with IS-IS metric 10)

| Link | Ends (port) | Subnet |
|---|---|---|
| L1 | dc1 `1/1/c1/1` ↔ SR1-ACC1 `1/1/c1/1` | 192.168.10.0/29 |
| L2 | dc2 `1/1/c1/1` ↔ SR1-ACC2 `1/1/c1/1` | 192.168.20.0/29 |
| L3 | ACCESS1-1 `1/1/c1/1` ↔ ACCESS1-2 `1/1/c1/1` | 192.168.70.0/29 |
| L4 | ACCESS1-2 `1/1/c2/1` ↔ ACCESS1-3 `1/1/c1/1` | 192.168.80.0/29 |
| L5 | SR1-ACC1 `1/1/c2/1` ↔ ACCESS1-1 `1/1/c2/1` | 192.168.50.0/29 |
| L6 | SR1-ACC2 `1/1/c2/1` ↔ ACCESS1-3 `1/1/c2/1` | 192.168.60.0/29 |
| L7 | SR1-ACC1 `1/1/c3/1` ↔ SR1-ACC2 `1/1/c3/1` | 192.168.10.24/29 |
| L8 | dc1 `1/1/c2/1` ↔ dc2 `1/1/c2/1` | 172.10.0.0/29 |

(The `1/1/cX/1` ports are 100G breakouts declared by the config; the names `L1`…`L8` are the ones used by the Agentic IP Lab.)

### Device connections

| Device | Interface | Address | Connected to | Use |
|---|---|---|---|---|
| RTU1 | eth1 | 192.168.100.3/24 | ACCESS1-1 `1/1/c3/1` | teleprotection (VPLS 100) |
| RTU1 | eth2 | 192.168.200.20/29 | ACCESS1-1 `1/1/c4/1` | SCADA (VPRN 200) |
| RTU2 | eth1 | 192.168.100.4/24 | ACCESS1-3 `1/1/c3/1` | teleprotection (VPLS 100) |
| RTU2 | eth2 | 192.168.200.10/29 | ACCESS1-3 `1/1/c4/1` | **not served** (no VPRN on ACCESS1-3) |
| SCADA | eth2 | 192.168.200.1/29 | dc2 `1/1/c3/1` | primary |
| SCADA | eth1 | — | dc1 `1/1/c3/1` | backup (failover) |

## 4. Network: control plane and services

- **IGP:** IS-IS **instance 1**, level 2 (instance 0 on the dc routers is empty), metric 10 on every link.
- **Segment Routing MPLS** (SRGB 20000–40000, verified on dc1) with **TI-LFA** on all nodes: after a failure the traffic moves to the backup path in ~35 ms.
- **BGP:** AS 65000, VPN-IPv4 iBGP between ACCESS1-1 and the two dc routers (group `SCADA`, 2 sessions Established).
- **Services:**

| Service | Type | Where | What it carries |
|---|---|---|---|
| 100 `TELEPROTECTION` | VPLS (spoke-sdp 100:100, **SDP 100 bound to the SR-TE LSP**, `sr-isis false`) | ACCESS1-1 ↔ ACCESS1-3, SAP `1/1/c3/1` | GOOSE RTU1 ↔ RTU2, network 192.168.100.0/24 |
| 200 `SCADA` / `RTU-SCADA` | VPRN (RD/RT 65000:200) | dc1, dc2 (gateway 192.168.200.2) and ACCESS1-1 (gateway 192.168.200.21) | IEC 104 SCADA ↔ RTU1, network 192.168.200.0/29 |

- **Flex-Algo 128 and SR-TE LSPs** (configuration generated by `agentic-ip-lab/bin/lab-config.js`, see §9): teleprotection is sensitive to **delay and jitter**. Flex-Algo 128 with the `delay` metric is active on all routers (Flex-Algo SIDs 21001–21013, static delay per interface, admin-group `high-jitter` excluded by the definition). SDP 100 uses the SR-TE LSPs `to-ACCESS1-3` (ACCESS1-1) and `TO-ACCESS1-1` (ACCESS1-3): a **dynamic** primary path `delay-dynamic` (CSPF with `metric-type delay`, no hops) and a standby `to-ACCESS1-3-backup` / `to-ACCESS1-1-backup` (`loose` hops via SR1-ACC1 / SR1-ACC2). State verified on 6 November 2026: LSPs, standby and SDP `up`, `check` aligned. They are shown with `show router mpls sr-te-lsp path` (not with `show router mpls lsp`).
- **What it takes for the LSP to follow the delay** (found on the lab): `point-to-point` IS-IS interfaces on the links (with `broadcast` the pseudonodes leave the delay incomplete and CSPF returns metric 16777215); `advertise-delay` and `traffic-engineering` in IS-IS on all routers; **every link interface enabled in both `mpls` and `rsvp`** (CSPF discards the other links: without it, the alternative via SR1-ACC1/SR1-ACC2 cannot be computed). An SR-TE LSP **does not re-optimise by itself** when the delay changes, not even with `delay-metric-limit` or `resignal-on-igp-event`: it needs the operational command `tools perform router "Base" mpls resignal sr-te-lsp "<lsp>" path "<path>"` (MD-CLI/SSH only), which the Agentic IP Lab runs after every delay change.
- **Normal teleprotection path:** ACCESS1-1 → ACCESS1-2 → ACCESS1-3 (L3, L4, 1.2 ms delay); minimum-delay alternative: L5 → L7 → L6 via SR1-ACC1 and SR1-ACC2 (1.3 ms), chosen by the LSP when L3 or L4 get worse.

Useful router commands:
```
show router isis 1 adjacency          show router bgp neighbor
show service service-using             show router mpls sr-te-lsp
show system license                    show port
```

## 5. Application hosts: RTUs and SCADA

| Host | Processes | Ports |
|---|---|---|
| RTU1, RTU2 | `tpt-daemon.py` (GOOSE, load generator, API) and `rtu_responder.py` (IEC 104 server) | GOOSE UDP **61850**, load UDP **61851**, HTTP API **8850**, IEC 104 TCP **2404** |
| SCADA | `scada_server.py` (IEC 104 client with primary/backup failover) | — |

- **Teleprotection (`tpt-daemon.py`):** IEC 61850-8-1 state machine (GOOSE over UDP, BER encoding): a heartbeat every 1000 ms, a burst of retransmissions at every trip/clear. A trip received from the peer is mirrored (intertripping); the clear stays an explicit operator action. API: `/status /log /start /stop /trip /clear /telemetry /load /load/start /load/stop`.
- **SCADA ↔ RTU1:** IEC 60870-5-104 over TCP/2404; if the primary link goes down, `failover.sh` moves the service to the backup (documentation in `SMART-GRID-DEMO/scada-simulator/README.md`).
- **L2 services with VLANs (tagged traffic):** for each L2 service the RTU has an `eth1.<vlan>` (802.1Q) sub-interface on the `eth1` link, created from the service registry (`services/`); today there is VLAN 200 (RTU1 172.16.200.1/24, RTU2 172.16.200.2/24). See [`services/README.md`](services/README.md).
- **Files mounted in the containers** (from `network.yaml`): `./scripts/tpt-daemon.py` → `/app/tpt-daemon.py` and `./scada-simulator` → `/opt/scada`, both relative to **`SMART-GRID-DEMO/`**. The daemon that runs is the one in `SMART-GRID-DEMO/scripts/`, not the one in `SmartGrid-Nokia-Dashboard/scripts/`: see [releasing the daemon](#releasing-a-new-tpt-daemonpy).

## 6. Telemetry

```
router (gNMI :57400) ──► gnmic (:9804, exporter) ──► Prometheus (:9090, scrape 15 s) ──► Grafana (:3001)
```
- **gnmic** subscribes to the 7 routers: counters and port state (every 10 s), interface and IS-IS state (on-change), IS-IS statistics, BGP, LSPs, routing table (every 30 s).
- **Prometheus** applies three recording rules: `interface_traffic_rate_in_bps`, `interface_traffic_rate_out_bps`, `interface_oper_state`.
- **Grafana** (configuration in `SMART-GRID-DEMO/configs/grafana/`): dashboards `smart-grid-mpls` (43 panels, the home) and `network-telemetry`, with the *flow panel* plugin.
- The dashboard backend (§7) queries the routers directly with `gnmic` on the host; it does not go through Prometheus.

## 7. Smart Grid Dashboard

`SmartGrid-Nokia-Dashboard/` — Node.js backend `ping-service.js` (port **3000**, it also serves the pages) and main page `smart-grid.html`. Contents:
- an animated simulation of the power grid (4 power plants, substations, feeders, city) tied to the state of the telecommunication network;
- the live MPLS topology, with failed links blinking red, node telemetry popups (ports, interfaces, IS-IS adjacencies, Segment Routing);
- the GOOSE teleprotection panel with Trip/Clear commands towards both RTUs;
- **SR-TE LSPs on the "MPLS Network" map**: shows the **actual path** of the teleprotection LSPs (both directions), read from the routers via gNMI (`GET /api/mpls/srte-lsp`, `actual-route-hop-list`): purple halo, animated dashes with arrows, numbered hops, previous path in red for 30 s after a change, summary bar and legend, in the style of the Agentic IP Lab. The size of the topology is set with `max-width` in `smart-grid.css` (`.mpls-diagram`). `ping-service.js` must be restarted after an API update;
- **Fault simulation** ("ACCESS1-1 Node Isolation" switch): shuts down the node's ports via gNMI (`POST /api/sim/port-state`);
- additional pages: `telemetry.html`, `network-topology.html`, `tpt-simulator.html`, `turbine.html`, `diagrams.html`, `index.html`.

Details, API and configuration: `SmartGrid-Nokia-Dashboard/README.md` and `SmartGrid-Documento-Tecnico.md`. The configuration is in `config.json` (nodes, IPs, RTUs, service ports).

## 8. Background traffic RTU1 ↔ RTU2

On its own, teleprotection only exchanges the GOOSE heartbeat (**~1.4 kbit/s** per direction). The daemon includes a UDP load generator (port 61851, independent of GOOSE).

```bash
cd SmartGrid-Nokia-Dashboard
./scripts/traffic-load.sh profile high     # 10 Mbit/s per direction (low = 2, medium = 6)
./scripts/traffic-load.sh start 8 1472     # custom: Mbit/s [bytes per packet]
./scripts/traffic-load.sh status           # measured rates, loss, delay, GOOSE health
./scripts/traffic-load.sh measure 10       # check independent of the eth1 counters
./scripts/traffic-load.sh stop
```
The load is **currently active at 10 Mbit/s** (`high` profile). In the tests the loss was 0% for hours at a steady rate; the cumulative counter after more than an hour shows 0.01–0.15% (a few thousand packets out of millions, probably during work on the lab). The load **does not restart by itself** after the containers or the daemons restart.

**Measured limit:** SR-SIM 25.10 forwards at most **~1000 packets/s per ingress port**, whatever the packet size or the number of flows (the packets reach the router container but the data plane counts 1000/s; the queues lose nothing). So the maximum bandwidth is `1000 × packet size`: with the 1514-byte SAP ports, about **12 Mbit/s**. The limit is per port, not per node (SCADA traffic, which enters on another port, is not affected).

**Generator safeguards:** a cap of 900 packets/s (GOOSE uses the same port and must still get through); it pauses if GOOSE is silent for 10 s and restarts by itself after 5 s of regular GOOSE (at most 3 times in 10 minutes); an explicit stop is final.

**To go beyond 12 Mbit/s** larger packets are needed: raise the MTU of the SAP ports `1/1/c3/1` of ACCESS1-1 and ACCESS1-3 (now 1514) and that of the VPLS 100 service. The network ports (8936) and the RTUs' `eth1` (9500) already allow it; with 9000-byte packets the same 1000 pkt/s would carry ~70 Mbit/s. It is a router configuration change, **not applied**.

Generator tests (loopback only, they do not touch the lab): `python3 scripts/test_load_generator.py`.

### Traffic generator towards the router interfaces (RETROGEN)

`Traffic-Gen-V1/retrogen/` contains RETROGEN (TCP/UDP generator, L2 and L3) and `lab_traffic.py`, which knows the lab's routers, interfaces, ports and MACs and sends traffic to a single interface (`mgmt`, link, `system`, VPRN interfaces) by running retrogen in the right container (the neighbouring router for links, a host for VPRNs). Cautious default: 100 pkt/s for 10 s, at most 900 pkt/s per port.

```bash
cd Traffic-Gen-V1/retrogen
./lab_traffic.py list ACCESS1-1 --paths                      # interfaces and where they are reached from
./lab_traffic.py send ACCESS1-2:TO-ACCESS1-1 --rate 50 --duration 10
./lab_traffic.py                                             # interactive menu
```
Details, options and limits in the `README.md` of that folder. Independent of the RTU1↔RTU2 load generator described above.

### Releasing a new `tpt-daemon.py`
1. Copy the file **in place** into the mounted folder: `cat SmartGrid-Nokia-Dashboard/scripts/tpt-daemon.py > SMART-GRID-DEMO/scripts/tpt-daemon.py` (same inode, so the bind mount sees it).
2. Check **inside** the container: `docker exec RTU1 md5sum /app/tpt-daemon.py` (and `grep` for a new string). `install-tpt.sh` is not enough: it skips the copy if the file already exists.
3. Restart the two daemons (a Python process keeps the old code in memory), with the same arguments as in `network.yaml`:
```bash
docker exec RTU1 sh -c "pkill -f '^python3 /app/tpt-daemon.py'"
docker exec -d RTU1 sh -c "nohup python3 /app/tpt-daemon.py --local 192.168.100.3 --peer 192.168.100.4 --api-port 8850 --auto-start --sim-telemetry >/tmp/tpt-daemon.log 2>&1 </dev/null &"
# RTU2: --local 192.168.100.4 --peer 192.168.100.3
```
The restart interrupts GOOSE for a few seconds and stops the background load.

## 9. Agentic IP Lab

`agentic-ip-lab/` — an interactive demo (Node.js ≥ 18, no dependencies) of the agentic control loop of the Appledore/Nokia white paper: **intent → observe → decide (digital twin + guardrails) → act → verify**, with human approval, rollback and escalation. Full documentation in its `README.md` (Italian).

- **Model:** `config.json` describes the 7 routers, the 8 links, the hosts and the two services (`S-TP`, `S-SCADA`); the tests compare this description with `network.yaml` (`node bin/check-lab.js`).
- **Scenarios:** silent optical degradation (L3), **latency increase** (L3, +3 s) and **jitter increase** (L3), fibre cut (L4), wrong change (L6), SCADA traffic peak, node down (SR1-ACC1). With latency and jitter the network corrects itself (Flex-Algo + LSP recomputation): the agent waits, verifies and documents without changing anything; it intervenes (LSP standby or IS-IS metric) only if that is not enough. Optional **Claude** brain (`ANTHROPIC_API_KEY` in `agentic-ip-lab/.env`).
- **Claude as the agent's brain** (optional): `npm install` in `agentic-ip-lab/`, then `ANTHROPIC_API_KEY=…` in the file `agentic-ip-lab/.env` (never in the repository), restart the server and select **Claude** in the "Brain" section. Step-by-step guide, variables (`AGENT_MODEL`, `AGENT_EFFORT`, proxy) and troubleshooting in [`agentic-ip-lab/README.md`](agentic-ip-lab/README.md#cervello-claude-claude-decide).
- **Real injection on the lab** (on by default): when the interface simulates a failure, it is executed on the real routers.

| Failure | Real effect |
|---|---|
| fibre cut, wrong change | `admin-state disable` of the two ports (gNMI) |
| node down | shuts down all the node's ports, including the SAPs towards RTU/SCADA (management stays up) |
| optical degradation | growing packet loss (`tc netem`) on the interfaces, then loss of signal |
| SCADA traffic peak | `iperf3` SCADA → RTU1 at 1:100 scale (30 Mbit/s cap) |
| latency / jitter increase | `tc netem delay` (with a large queue above 500 ms) + static interface delay (`if-attribute delay static`) + admin-group `high-jitter` above threshold; then an explicit `resignal` of the LSPs |
| agent's IS-IS metric | written on the two routers, removed on rollback |
| agent's SDP/LSP | only the deviations from the baseline (primary path shut down, SDP on `sr-isis`), in one atomic request |

- **Safety:** everything is reversible and tracked in `agentic-ip-lab/.lab-state.json`; only ports and metrics changed by the driver are touched (a port already shut down by the operator is neither touched nor brought back up). Reset, "Repair" and server exit (`SIGINT`/`SIGTERM`) restore the lab; at start-up the leftovers of an interrupted run are undone. It never runs `docker stop` or `admin save`. After a crash: `node bin/restore-lab.js` (or `--force`). `CLAB_EXEC=0 node server.js` = dry run, no commands.
- **Actual LSP path:** in real mode the driver reads the actual hops of the two LSPs from the routers every 5 s and the dashboard shows them as "read from the router" (otherwise "simulated"). If the router does not recompute, it says so.
- **Router configuration:** `node bin/lab-config.js plan|mdcli|check|apply|rollback` generates from `config.json` the phases `p2p` → `foundation` → `lsp` → `sdp` → `trigger` (Flex-Algo, LSPs, SDP 100). `apply` requires `--yes` and never saves to disk; `check` is read-only. Details and limits in the `agentic-ip-lab/` README.
- **Automatic restore:** when a failure is repaired, the agent undoes its own changes (LSP primary path back up, metric, bandwidth limit) with a "Restore" incident, subject to twin, guardrails and approval according to the autonomy level.
- **MD-CLI lock:** with a `configure exclusive` session open, gNMI writes fail: the driver reports it ("Real lab" tab) and retries by itself.
- **Current state:** the server on port 3100 is in **real** mode.
- **Interactions to know about:** the dashboard's *Fault simulation* switch and the Agentic IP Lab both act on the ports' `admin-state`: do not use them together on the same links. If a failure isolates the RTUs for more than 10 s, the load generator (§8) pauses and restarts by itself once GOOSE is back.
- **Interface:** in the style of the Smart Grid dashboard (grey-beige paper, Archivo + IBM Plex Mono), with a control-loop stepper, telemetry of the selected link with the agent's thresholds, and a "Real lab" tab with every command executed.

## 10. Start, stop, recovery

### Two scripts, two jobs: `lab.sh` and `start-all.sh`

The project has two parts that are started separately:

- **the network lab**: the containerlab containers (7 SR-SIM routers, RTU1, RTU2, SCADA, telemetry and, in the PCE variant, Pola, GoBGP and pce-bridge);
- **the web applications**: the Smart Grid Dashboard (`ping-service.js`, port 3000) and the Agentic IP Lab with the project Home (`server.js`, port 3100), Node.js processes that run on the host and talk to the lab.

| | `lab.sh` | `start-all.sh` |
|---|---|---|
| **What it starts** | the **network lab** (containerlab) | the **web applications** (dashboard and Agentic IP Lab / Home) |
| **What it chooses** | the lab type: standard, with PCE, with PCE + L2 services | the address the web servers are published on (`LAB_BIND`) |
| **What else it does** | lab status, RTU/SCADA repair, re-applying the L2 services from the registry, stopping the lab | opens the browser; stays in the foreground and Ctrl+C stops the services it started (the Agentic IP Lab restores the lab first) |
| **How to use it** | interactive arrow-key menu or direct commands: `./lab.sh pce` | `bash start-all.sh` (options `--host`, `--reconfigure`, `--no-open`, `--sim`, `--supervised`) |
| **How long it takes** | minutes: it creates or recreates the routers | seconds |
| **Scripts it uses** | `SMART-GRID-DEMO/pce/pce-up.sh`, `pce-down.sh`, `SmartGrid-Nokia-Dashboard/services.js` | `ping-service.js`, `agentic-ip-lab/server.js` |
| **When** | to choose or change the lab, after a host reboot | always, so that the dashboard and the Home are reachable |

How they work together:

- **First installation:** `./lab.sh` to start the lab, then `bash start-all.sh` for the web applications. On its first run `start-all.sh` asks for the listening address and saves it in `.env`.
- **systemd service (recommended on a server):** `start-all.sh` can run as a user service, so the web applications restart by themselves if they stop and when the machine boots:
  ```ini
  # ~/.config/systemd/user/smartgrid.service
  [Unit]
  Description=Smart Grid Dashboard + Agentic IP Lab
  After=network-online.target

  [Service]
  Type=simple
  WorkingDirectory=%h/SMART-GRID-LAB
  ExecStart=/bin/bash %h/SMART-GRID-LAB/start-all.sh --no-open --supervised
  Restart=always
  RestartSec=5
  TimeoutStopSec=60

  [Install]
  WantedBy=default.target
  ```
  ```bash
  systemctl --user daemon-reload && systemctl --user enable --now smartgrid
  sudo loginctl enable-linger $USER          # the service starts even without an open session
  ```
  The service cannot ask questions: the address must be chosen beforehand, once, with an interactive `bash start-all.sh` or with `--host <IP>`.
- **Changing lab:** when `lab.sh` recreates the routers (through `pce-up.sh`/`pce-down.sh`) it stops the `smartgrid` service and restarts it at the end; without the service, after `lab.sh` run `start-all.sh` again if the web applications are not running.
- **Stopping:** "Stop the lab" in `lab.sh` stops the lab and the `smartgrid` service too; a `start-all.sh` started by hand is stopped with Ctrl+C.

### Requirements

| Environment | Python | Programs |
|---|---|---|
| Lab: Linux, or devcontainer on the Mac | [`requirements.txt`](requirements.txt) (PyYAML) | Docker, containerlab ≥ 0.69, Node.js ≥ 18, `gnmic`, `sshpass`, `git`, `curl`, `sudo`; Nokia SR-SIM image and licence |
| Mac, outside the devcontainer | no packages (`unoq/ponte_udp.py` uses the standard library only) | OrbStack, `python3` |
| Arduino UNO Q | Pillow, only for the e-ink display: `sudo apt install python3-pil fonts-dejavu-core` | installed by the scripts in `unoq/` |
| RTU tests and Modbus trials, on a PC | [`unoq/smartgrid-arduino/requirements.txt`](unoq/smartgrid-arduino/requirements.txt), Python ≥ 3.10 | `g++` |

In the devcontainer the programs and PyYAML are already there (base image and `.devcontainer/setup.sh`); the SR-SIM image and the licence must be loaded by hand ([`docs/pce/README.md`](docs/pce/README.md), §3). On Linux without the devcontainer, install PyYAML with `sudo apt install python3-yaml` or `pip install -r requirements.txt`: root's `python3` needs it too, because `pce-up.sh` runs it with `sudo`.

### Guided start (recommended)

`lab.sh` is a terminal application (in English, with a neon "cyberpunk" look) that asks which lab to start and starts it with the right configurations.

```bash
cd SMART-GRID-LAB
./lab.sh            # or: make lab
```

| Menu item | What it does |
|---|---|
| **Standard lab** | standard lab (`network.yaml`): 7 routers, RTUs, SCADA, telemetry, dashboard |
| **Lab with PCE** | lab with PCE (`network.pce.yaml`): adds Pola, GoBGP (BGP-LS), pce-bridge and the `/pce.html` view (§14) |
| **Lab with PCE + L2 services** | lab with PCE, then re-applies all the L2 services of the `services/` registry (PCE LSPs, routers, RTU sub-interfaces) and verifies them |
| **Apply saved L2 services** | re-applies the registry's services to the running lab |
| **Lab status** | routers, dashboard, GOOSE, PCEP sessions, TED, VLAN 200 |
| **Repair RTU/SCADA** | if `apk add python3` failed or a daemon is missing, reinstalls python3 and restarts only the missing daemons (from the topology's `exec` lines) |
| **Stop the lab** | `clab destroy` without `--cleanup` (`clab-Smart-Grid/` is kept) and stops the `smartgrid` service |

Choosing a start, "Apply saved L2 services" or "Stop the lab" first opens a **description page**: what that lab is, the topology diagram, what gets started, what you can do afterwards, the registry's services (where relevant) and what happens to the running lab (created, recreated, replaced or only updated). At the bottom you choose **▶ Start** or **◀ Back** with ←/→; the page counts as the confirmation. "Lab status" and "Repair RTU/SCADA" start immediately.

Keys: **↑/↓** (or j/k) to move, **Enter** to choose, **1–8** to jump to an item, **q** or **Esc** to quit. Confirmations are chosen with **←/→** and default to **No**, so a careless Enter does not recreate the lab. Without an interactive terminal (in a pipe, for example) the menu becomes numbered. `NO_ANIM=1` skips the start-up sequence, `NO_COLOR=1` disables colours.

The same commands without the menu, useful in scripts:
```bash
./lab.sh standard [--yes]     # standard lab
./lab.sh pce [--yes]          # lab with PCE
./lab.sh pce-services [--yes] # lab with PCE + the registry's L2 services
./lab.sh services             # re-apply the L2 services to the running lab
./lab.sh status               # status
./lab.sh fix                  # check and repair RTU1, RTU2 and SCADA
./lab.sh stop [--yes]         # stop the lab
```

- **Switching from one lab type to another recreates the routers** (from the startup configs, without `--cleanup`): changes not saved on the routers (`admin save`) are lost, and GOOSE, telemetry and dashboard stop for a few minutes. That is why `lab.sh` asks for confirmation; `--yes` skips it.
- After every start it checks RTU1, RTU2 and SCADA and repairs the missing daemons.
- It reuses the project scripts (`SMART-GRID-DEMO/pce/pce-up.sh`, `pce-down.sh`, `SmartGrid-Nokia-Dashboard/services.js`): the messages they print during start-up are in Italian.

### Web server address (installation on a remote server)

The dashboard (port 3000) and the Home / Agentic IP Lab (port 3100) must listen on an address the clients can reach. **On the first interactive run** `start-all.sh` lists the server's IPs (excluding Docker's and containerlab's internal interfaces) and asks which one to use (the prompt is in Italian):

```
Su quale indirizzo vuoi pubblicare la dashboard (porta 3000) e la Home / Agentic IP Lab (porta 3100)?
  1) 172.18.172.179   interfaccia eno1
  2) 0.0.0.0          tutte le interfacce
  3) 127.0.0.1        solo questo server (nessun accesso remoto)
  4) un altro indirizzo
```
(1 = a server IP, 2 = all interfaces, 3 = this server only, no remote access, 4 = another address.)

The choice is saved in `.env` in the repository root (`LAB_BIND=…`, an unversioned file; template in `.env.example`) and reused on the next starts, also by the systemd service, which cannot ask questions.

```bash
bash start-all.sh --host 192.0.2.10     # sets the address without questions (and saves it)
bash start-all.sh --reconfigure         # asks for the address again
```

- Without `LAB_BIND` (and without a terminal) the previous behaviour applies: dashboard on all interfaces, Agentic IP Lab on `HOST` from `agentic-ip-lab/.env` (default `127.0.0.1`, local only).
- `lab.sh` and `scenarios/run.py` read the same `LAB_BIND` to reach the dashboard. The web pages always use the address they were opened from.
- ⚠ The web servers have no authentication and the dashboard can change the router configuration (L2 services, PCE LSPs): on a shared network, restrict ports 3000 and 3100 with a firewall.

### Full start
```bash
cd SMART-GRID-LAB/SMART-GRID-DEMO
bash start-lab.sh                 # clab deploy + start of ping-service.js (port 3000, log /tmp/ping-service.log)
bash start-lab.sh --redeploy      # destroys the lab first (without --cleanup), then recreates it; ./lab.sh is now preferred
```
Then:
```bash
cd ..                                       # repository root
bash start-all.sh                           # Smart Grid Dashboard (3000) + Agentic IP Lab (3100) with one command; Ctrl+C stops them
bash start-all.sh --sim                     # same, but the Agentic IP Lab only uses the simulator and does not touch the routers
bash start-all.sh --no-open                 # does not open the browser
cd SmartGrid-Nokia-Dashboard && ./scripts/traffic-load.sh profile high    # background traffic (§8)
```
`start-all.sh` opens in the browser, in this order, the project Home (`http://localhost:3100/home`, from which the dashboards can be reached), the Smart Grid Dashboard and the Agentic IP Lab. It stays in the foreground and writes the logs to `/tmp/ping-service.log` and `/tmp/agentic-ip-lab.log`. A service already listening on its port (for example the dashboard started by `start-lab.sh`) is neither restarted nor stopped: on exit it only stops the ones it started. The Agentic IP Lab receives `SIGTERM` and puts the lab back as it was before exiting (up to half a minute). To start just one: `cd agentic-ip-lab && node server.js` (port 3100: project Home on `/`, Agentic IP Lab on `/lab`).
The IPs are fixed and the RTU daemons start by themselves (`exec` in `network.yaml`); the routers take a few minutes to boot.

### Quick check
```bash
docker ps --format '{{.Names}}\t{{.Status}}'                  # 14 lab containers
ssh admin@192.168.30.11 'show router isis 1 adjacency'        # expected adjacencies: dc 2, aggregation 3, access 2
./scripts/traffic-load.sh status                              # RTUs: GOOSE and load
node agentic-ip-lab/bin/check-lab.js       # agent model aligned with network.yaml
```

### Configuration and persistence
- The routers' startup configuration is in `SMART-GRID-DEMO/clab-Smart-Grid/<node>/A/config/cf3/config.cfg`. **Unsaved changes (`admin save`) are lost when the router restarts.**
- ⚠ `clab destroy --cleanup` removes the lab folder (no project script uses it any more): copy `clab-Smart-Grid/` first if it contains saved configurations you want to keep.
- For permanent changes: change the configuration, then `admin save` on every node touched.

### Stop
```bash
./lab.sh stop                                                  # recommended: stops the lab and the smartgrid service
cd SMART-GRID-DEMO && sudo clab destroy -t network.yaml        # by hand (without --cleanup: clab-Smart-Grid/ is kept)
```
Before stopping the Agentic IP Lab with an active failure use `SIGTERM` (not `kill -9`): it restores the lab before exiting.

## 11. Limits and known issues

| Topic | What | Effect / what to do |
|---|---|---|
| **Licence** | the SR-SIM licence (`license.txt`, "Standard", `TiMOS-[BC]-25.*`) **has been renewed: valid until 10 February 2027** (`show system license`) | after it expires the routers do not restart: renew it beforehand |
| Performance | ~1000 packets/s per ingress port (§8) | maximum bandwidth ~12 Mbit/s with 1514-byte packets |
| Segment Routing | _Fixed on 1 December 2026:_ SR1-ACC2 was missing its Node-SID, it now has 20004 (config saved on the router and in `saved-configs/`). The original is in `saved-configs/orig-pre-pce/` | — |
| Interface names | on SR1-ACC2 the interface `TO-DC1` is connected to **dc2**; on SR1-ACC1 the interface towards ACCESS1-1 is called `TO-ACCESS-1-1` (with an extra dash) | cosmetic only, but watch out in scripts that use the names |
| RTU2's SCADA service | RTU2 has `eth2` 192.168.200.10/29 but ACCESS1-3 has no VPRN 200 | RTU2's SCADA leg is not served; SCADA only talks to RTU1 |
| IS-IS | the dc routers have an empty `isis 0` instance | always use instance **1** in commands and gNMI paths |
| Labels | on the MPLS map of `smart-grid.html` and in `diagrams.html` RTU1 and RTU2 have their management IPs **swapped** (real: RTU1 `.6`, RTU2 `.7`; `telemetry.html` is correct) | on-screen documentation only |
| Dashboard README | less up to date than this file (for example about opening the local file) | the page is served at http://<SERVER-IP>:3000/smart-grid.html |
| Container network | the containers have no direct Internet access; `network.yaml` uses the proxy `http://<PROXY-IP>:8000` (configurable with `LAB_HTTP_PROXY`, see `SMART-GRID-DEMO/.env.example`) for `apk` | installing packages requires the proxy |
| Privileges | `tc` and `nsenter` require passwordless `sudo` (present) | needed for the Agentic IP Lab's packet loss (`netem`) |

## 12. Common problems

| Symptom | Likely cause | Fix |
|---|---|---|
| The dashboard or the Home do not open from another PC | the web servers listen only locally (`127.0.0.1`) or on an unreachable address | `bash start-all.sh --reconfigure` (or `--host <IP>`) and choose a server IP; check the firewall on ports 3000 and 3100 |
| The dashboard shows everything offline or "Backend checking…" | `ping-service.js` stopped | from `SmartGrid-Nokia-Dashboard/`: `NO_PROXY=localhost,127.0.0.1,192.168.30.*,192.168.100.*,192.168.200.* nohup node ping-service.js > /tmp/ping-service.log 2>&1 &` (`start-lab.sh` also redeploys the lab) |
| `peer_alive: false` on the RTUs | GOOSE interrupted (port down, node isolated, daemon stopped) | check ports `1/1/c3/1`; `docker exec RTU1 ps` |
| RTU or SCADA daemons not started after a deploy (`apk add python3` failed) | proxy temporarily unreachable during the deploy | `./lab.sh fix` (reinstalls python3 and restarts only the missing daemons) |
| The background load is at zero | it stopped (daemon restart, pause for lost GOOSE, explicit stop) | `./scripts/traffic-load.sh status` then `profile high` |
| A link stays "down" after a test | injected failure not restored (crash) | `node agentic-ip-lab/bin/restore-lab.js --force` |
| `gnmic` answers "tls: first record does not look like a TLS handshake" | `--insecure` missing | use `--insecure` (`skip-verify` is not enough) |
| Failure injected but no change on the routers | **exclusive** MD-CLI session open (`MGMT_CORE #2052`) | `show system management-interface configuration-sessions`; close it with `discard` and `quit-config`: the driver retries by itself |
| SR-TE LSP down with `no-cspf-route-to-destination` / `delayMetricLimitExceeded` | broadcast IS-IS interfaces (incomplete delay) or links without `mpls`/`rsvp` enabled | `node agentic-ip-lab/bin/lab-config.js check`, then phases `p2p` and `foundation` (see §4) |
| Metric or configuration gone after a restart | `admin save` was not done | redo the change and save |
| A new `tpt-daemon.py` that "has no effect" | the container runs the copy in `SMART-GRID-DEMO/scripts/` or the process was not restarted | see "Releasing a new `tpt-daemon.py`" |

## 13. Folder structure

```
SMART-GRID-LAB/
├── README.md, README.en.md            this file, in Italian and in English
├── .github/workflows/checks.yml       CI: shellcheck, JS/Python/JSON syntax, L2 service tests, build.py alignment
├── SMART-GRID-DEMO/                   definition and state of the containerlab lab
│   ├── network.yaml                   topology (source of truth), hosts, telemetry
│   ├── start-lab.sh                   lab deploy + start of the dashboard backend
│   ├── license.txt                    SR-SIM licence (expires 10/02/2027)
│   ├── gnmic.yaml                     gNMI subscriptions
│   ├── configs/prometheus, configs/grafana   Prometheus and Grafana configuration
│   ├── scada-simulator/               IEC 104: RTU server, SCADA client, failover (mounted in /opt/scada)
│   ├── scripts/tpt-daemon.py          daemon actually run by the RTUs (mounted in /app)
│   ├── pce/                           PCE variant: build.py (generates network.pce.yaml), Pola, GoBGP, pce-bridge
│   ├── clab-Smart-Grid/               lab state: saved configs, ansible/nornir inventories
│   └── network.drawio, *.svg          topology diagrams
├── requirements.txt                   Python packages of the lab (§10, "Requirements")
├── .env.example                       template of .env: LAB_BIND, web server address
├── lab.sh                             guided start: chooses and starts the lab (standard / PCE / PCE + L2 services)
├── Makefile                           quick commands (`make help`): PCE, scenarios, dashboard, tests
├── scenarios/                         PCE scenarios: scenarios.json, run.py (§14)
├── services/                          L2 service registry (VPLS/EVPN): one JSON per service (§14)
├── docs/pce/                          PCE guide and development phase reports
├── Traffic-Gen-V1/retrogen/           RETROGEN + lab_traffic.py: traffic towards the router interfaces (§8)
└── SmartGrid-Nokia-Dashboard/         web dashboard and backend
    ├── ping-service.js                backend (port 3000): HTTP routes and server start-up
    ├── lib/                           backend modules: context (config), tpt, gnmi, node-data, telemetry, health, pce-proxy, cli
    ├── services.js / services.html    L2 services: generation, application, verification / "L2 services" page
    ├── topo-map.js, i18n.js           shared modules of pce.html and services.html: network map, IT/EN language
    ├── test/                          tests of services.js and of the terminal allowlist (`node --test SmartGrid-Nokia-Dashboard/test/`)
    ├── smart-grid.html / smart-grid.js / turbine-*.{js,css}   main page
    ├── telemetry.html, network-topology.html, tpt-simulator.html, diagrams.html, …   additional pages
    ├── config.json                    nodes, IPs, RTUs and services; "topology": map, links and L2 sites (served by /api/topology)
    ├── scripts/tpt-daemon.py          daemon source (to be copied into SMART-GRID-DEMO/scripts)
    ├── scripts/traffic-load.sh        background traffic RTU1 ↔ RTU2
    ├── scripts/test_load_generator.py load generator tests (loopback)
    ├── scripts/install-tpt.sh         daemon installation (see §8 for the limits)
    ├── README.md                      dashboard documentation
    └── SmartGrid-Documento-Tecnico.md technical document (Italian)

agentic-ip-lab/     Agentic IP Lab (AI agent, twin, real injection)
```

## 14. PCE (variant with Pola)

The lab has a variant with a **stateful PCE** (Pola, PCEP, BGP-LS with GoBGP) that computes and recomputes SR-TE paths on top of IS-IS and TI-LFA, with a view in the dashboard (`/pce.html`) and four scenarios (low latency, 1+1 disjoint, symmetry, failure and re-optimisation).

```bash
make pce-images      # once: builds Pola and GoBGP
make pce-up          # recreates the lab with the PCE (a few minutes; the routers restart from the startup configs)
make pce-test        # smoke test
make pce-scenarios   # the four scenarios with checks
make pce-down        # back to the lab without PCE
```
Full guide, architecture, API, limits, Codespaces and student exercises: [`docs/pce/README.md`](docs/pce/README.md) (Italian). The variant is generated by `SMART-GRID-DEMO/pce/build.py` and does not modify `network.yaml`.

### L2 services (VPLS and EVPN) and the "L2 services" page

The dashboard has an **L2 services** page (`http://localhost:3000/services.html`, linked from `pce.html` and from the MPLS map) that creates a **VPLS** or **EVPN** service between ACCESS1-1 and ACCESS1-3 and applies the configuration at every layer: access port in dot1q, BGP EVPN, tunnel tag and PCE template, service, PCE LSPs (one per direction) and the RTUs' `eth1.<vlan>` sub-interfaces. Before applying it shows a preview of the commands per router and runs `validate` and `compare`; afterwards it verifies the service and the ping between the RTUs.

The full process of creating services and LSPs, with diagrams, is in [`docs/pce/SERVIZI-E-LSP.md`](docs/pce/SERVIZI-E-LSP.md) (Italian).

#### The services page

The page (IT/EN) shares the look of `pce.html`:

- **Map**: L2 services and SCADA telecontrol on the network links; halo and arrows for services over PCE LSPs, dashes for those over SR-ISIS (estimated IGP path). Click a router, the SCADA or a registry row to highlight it, `Esc` to clear; the "Show" buttons toggle L2 services, SCADA and metrics.
- **SCADA telecontrol** (VPRN 200, IEC 60870-5-104): session, active uplink (primary or backup), path and, for each RTU, whether it is **physical** (Arduino UNO Q, `./lab.sh rtu fisica`) or **virtual** (container) and the last measurement. RTU2 is shown as "not served" as long as VPRN 200 is missing on ACCESS1-3: once configured, set `served: true` in the `topology.scada` section of `config.json`.
- **Interactive terminal** at the bottom of the page. A context block is *derived* from the TED, the registry and the PCE LSPs and is labelled as such. Typed commands are labelled by origin:
  - local commands: `help`, `nodes`, `services`, `select <router>`, `trace <service>`, `disconnect`, `clear`, `history`;
  - `show …`, `ping …`, `traceroute …`, which **really run on the selected router** over SSH (filters `| match`, `| count`, `| no-more`); arrow keys recall the history, `Tab` completes.
- Registry table, new-service form, preview and operations log.

> **Security note.** This is a lab: the dashboard has **no authentication** and uses the lab's default router credentials. The services API changes router configuration; the terminal is limited to read-only commands (allowlist in `lib/cli.js`, optional token `SMARTGRID_CLI_TOKEN`). Do not expose port 3000 to untrusted networks.

The services are saved in the [`services/`](services/README.md) registry (one JSON per service) and `lab.sh` re-applies them after start-up. The VLAN 200 service over PCE LSPs (`TELEPROTECTION-PCE-CONTROLLED`) is the first in the registry; how the binding between the service and the PCE LSPs works: [`docs/pce/L2-VLAN200.md`](docs/pce/L2-VLAN200.md) (Italian).

```bash
make services-check   # preview and validate of all the registry's services
make services-apply   # re-apply all the services (routers + RTUs + LSPs)
```
