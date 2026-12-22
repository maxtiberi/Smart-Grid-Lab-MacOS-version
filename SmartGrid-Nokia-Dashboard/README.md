# SmartGrid Nokia Dashboard

Interactive web dashboard for a Nokia SR-OS smart-grid teleprotection lab.  
Combines animated power-grid simulation with live telemetry from real Nokia SR-1 (srsim) routers, IEC 61850 GOOSE teleprotection monitoring, and per-link fault visualisation.

---

## Contents

1. [Architecture](#architecture)
2. [Network Topology](#network-topology)
3. [Features](#features)
4. [Prerequisites](#prerequisites)
5. [Installation & Startup](#installation--startup)
6. [API Reference](#api-reference)
7. [Configuration](#configuration)
8. [Monitoring Loops](#monitoring-loops)
9. [Teleprotection (IEC 61850 GOOSE)](#teleprotection-iec-61850-goose)
10. [Scripts](#scripts)
11. [File Structure](#file-structure)
12. [Troubleshooting](#troubleshooting)

---

## Architecture

```
 ┌──────────────────────────────────────────────────────────────────┐
 │                        config.json                               │
 │   nodes · links · credentials · RTU endpoints · grid params      │
 └─────────────────────┬────────────────────────────────────────────┘
                       │  loaded at startup by both backend + frontend
                       │
        ┌──────────────▼──────────────────────────────────┐
        │              ping-service.js (port 3000)        │
        │                                                  │
        │  • ICMP ping (whitelisted IPs)                   │
        │  • gNMI via docker exec gnmic (on demand)        │
        │  • /api/mpls/access-health   (10 s poll)         │
        │  • /api/mpls/link-health     (15 s poll)         │
        │  • /api/tpt/*  → proxy to tpt-daemon.py          │
        │  • /gnmic/node/:id  → live node telemetry        │
        │  • /gnmi/status|start|stop  (legacy gNMI svc)    │
        │  • /api/topology, /api/pce/*, /api/services      │
        └────────────────────┬────────────────────────────┘
                             │  REST (fetch)
                             ▼
                      smart-grid.js  (browser)
                      SmartGrid class + IIFEs
                             │
                             ▼
                      smart-grid.html  (browser)
                      SVG topology + panels + popups


 Containerlab network (192.168.30.0/24):
 ┌────────────────────────────────────────────────────────────────┐
 │  SR-OS routers (srsim 25.10.R1)  ←─ gNMI :57400 ──► gnmic   │
 │  dc1 dc2 acc1 acc2 a1-1 a1-2 a1-3                             │
 │                                                                │
 │  RTU containers (Linux)                                        │
 │  rtu1 (192.168.30.7)  rtu2 (192.168.30.6)                     │
 │    └─ tpt-daemon.py (HTTP :8850, UDP GOOSE :61850) ──────────► │
 └────────────────────────────────────────────────────────────────┘
```

**Backend modules.** `ping-service.js` holds only the HTTP routes and the server start-up; the logic is in `lib/`:

| Module | Content |
|---|---|
| `lib/context.js` | `config.json`, port, IP whitelist, network access (`net-exec.js`), gNMI credentials |
| `lib/tpt.js` | proxy to the RTU `tpt-daemon.py` |
| `lib/gnmi.js` | gnmic calls (get/subscribe) |
| `lib/node-data.js` | per-node data for the popups (`/gnmic/node/:id`) |
| `lib/telemetry.js` | SR-TE LSPs, telemetry and SSE streams |
| `lib/health.js` | access and link health polls |
| `lib/pce-proxy.js` | proxy `/api/pce/*` → pce-bridge |
| `lib/scada.js` | parses the SCADA log for `/api/scada/status` (IEC 104 session, active uplink, last measurement, stale log) |
| `lib/cli.js` | `/api/cli`: read-only router commands for the `services.html` terminal (allowlist `show` / `ping` / `traceroute`, filters `\| match`, `\| count`, `\| no-more`) |

`services.js` (L2 services) and `scenarios.js` (PCE scenarios) are separate modules mounted on `/api/services` and `/api/pce/scenarios`.

**Shared front-end modules** of `pce.html` and `services.html`: `topo-map.js` draws the network map (tiers, routers, links L1–L8, RTUs, LSPs with halo, flow and arrows) from `/api/topology`; `i18n.js` handles the IT/EN switch (`localStorage` key `tp-lang`, shared with the Home), DOM translation and the rewriting of server messages.

**Tests:** `node --test SmartGrid-Nokia-Dashboard/test/` (no lab needed). The same checks run in GitHub Actions (`.github/workflows/checks.yml` at the repository root).

**Request flow for link health:**
1. Browser polls `/api/mpls/link-health` every 15 s
2. ping-service queries all 7 nodes in parallel via `docker exec gnmic … get --path '/state/port[port-id=*]/oper-state'`
3. Port states are mapped to the 10 logical topology links
4. Browser toggles `.mpls-link-fault` CSS class on each `<line>` element → red blinking indicator

---

## Network Topology

### SR-OS Nodes

| Node key | Container name | IP | Role | Ports (links) |
|---|---|---|---|---|
| mpls-dc1 | DC-1 (dc1) | 192.168.30.2 | Core | c1/1→ACC1, c2/1→DC-2 |
| mpls-dc2 | DC-2 (dc2) | 192.168.30.3 | Core | c1/1→ACC2, c2/1→DC-1 |
| mpls-acc1 | SR1-ACC1 (acc1) | 192.168.30.4 | Aggregation | c1/1→DC-1, c2/1→ACCESS1-1, c3/1→ACC2 |
| mpls-acc2 | SR1-ACC2 (acc2) | 192.168.30.5 | Aggregation | c1/1→DC-2, c2/1→ACCESS1-3, c3/1→ACC1 |
| mpls-a1-1 | ACCESS1-1 | 192.168.30.11 | Access | c1/1→ACCESS1-2, c2/1→ACC1, c3/1→RTU1 |
| mpls-a1-2 | ACCESS1-2 | 192.168.30.12 | Access | c1/1→ACCESS1-1, c2/1→ACCESS1-3 |
| mpls-a1-3 | ACCESS1-3 | 192.168.30.13 | Access | c1/1→ACCESS1-2, c2/1→ACC2, c3/1→RTU2 |

### Infrastructure

| Container | IP | Role |
|---|---|---|
| gnmic | 192.168.30.10 | gNMI collector (gnmic binary at /app/gnmic, API :9804) |
| gnmi-relay | 192.168.30.20 | TCP relay host:57400 → dc1:57400 |

### RTUs

| RTU | Container IP | GOOSE IP | Peer GOOSE IP | HTTP API |
|---|---|---|---|---|
| RTU1 | 192.168.30.7 | 192.168.100.3 | 192.168.100.4 | :8850 |
| RTU2 | 192.168.30.6 | 192.168.100.4 | 192.168.100.3 | :8850 |

### Topology Links (10 total)

| Link ID | Endpoint A | Endpoint B |
|---|---|---|
| link-dc1-dc2 | dc1 · 1/1/c2/1 | dc2 · 1/1/c2/1 |
| link-dc1-acc1 | dc1 · 1/1/c1/1 | acc1 · 1/1/c1/1 |
| link-dc2-acc2 | dc2 · 1/1/c1/1 | acc2 · 1/1/c1/1 |
| link-acc1-acc2 | acc1 · 1/1/c3/1 | acc2 · 1/1/c3/1 |
| link-acc1-a1-1 | acc1 · 1/1/c2/1 | a1-1 · 1/1/c2/1 |
| link-acc2-a1-3 | acc2 · 1/1/c2/1 | a1-3 · 1/1/c2/1 |
| link-a1-1-a1-2 | a1-1 · 1/1/c1/1 | a1-2 · 1/1/c1/1 |
| link-a1-2-a1-3 | a1-2 · 1/1/c2/1 | a1-3 · 1/1/c1/1 |
| link-a1-1-rtu1 | a1-1 · 1/1/c3/1 | *(RTU — unmonitored)* |
| link-a1-3-rtu2 | a1-3 · 1/1/c3/1 | *(RTU — unmonitored)* |

---

## Features

### Power Grid Simulation

- **4 power plants**: Nuclear α (1.2 GW), Nuclear β (1.2 GW), Solar (800 MW), Wind (400 MW)
- Animated energy flow from generation → step-up substation → feeders F1–F4 → secondary substations S1–S4 → city (2.8 GW demand)
- Nuclear plants have adjustable power sliders (0–100%)
- Solar/wind add realistic ±5%/±7.5% noise via continuous animation loop
- DER node (PV + BESS, 350 kW) on Feeder F4 with bidirectional flow
- **Transmission power reduction**: each offline access node reduces city power by 25%
- Draggable topology nodes with live-updating connection paths

### MPLS Network Topology (Live)

- SVG diagram of the full 7-node SR-OS topology with role-differentiated link styles (core / aggregation / access / RTU)
- **Link fault visualisation**: any port reporting `down` via gNMI turns the corresponding link red and blinking
- Clickable nodes (DC-1, DC-2, ACCESS1-1) open live telemetry popups showing:
  - Physical port grid (colour-coded: up=green, down=red, unconfigured=grey)
  - Router interfaces table (oper-state, IP, in/out packet counters)
  - IS-IS adjacency status (level, neighbour, state, metric)
  - Segment Routing summary (prefix-SIDs, active adjacency-SIDs)

### Teleprotection System (IEC 61850 GOOSE)

- Industrial-infographic panel: 400 kV HV line, transformers, 19" rack RTU illustrations, MPLS-TP comm link
- Animated GOOSE packet pulses (forward + return) between ACCESS1-1 and ACCESS1-3
- **ACCESS1-1 ↔ RTU1 link fault indicator**: when port 1/1/c3/1 on ACCESS1-1 reports `down`, the comm line turns red and a `LINK FAULT` badge appears at the midpoint
- Trip/Clear controls proxied to both RTU daemons simultaneously
- Teleprotection state badge: CLOSED (normal) / OPEN (fault/trip)

### Statistics Rings

Three circular progress rings updated every monitoring cycle:
- **Routers online** (out of 7)
- **RTUs reachable** (out of 2)
- **Overall health** (weighted average)

### Security Panel

Toggle between secure (green, AES-256 shield icons) and insecure (red, open-lock icons) packet animations on the topology links.

### Manual Override

Forces all devices online and all links up. Disables all monitoring polls while active. Restores previous state on deactivation.

---

## Prerequisites

- **Docker** with containerlab deployed (`clab deploy`)
- **Node.js** ≥ 14
- **gnmic** container running (`docker ps | grep gnmic`)
- RTU containers running (`docker ps | grep rtu`)
- Modern browser (Chrome 90+, Firefox 88+, Safari 14+)

---

## Installation & Startup

### 1. Install Node dependencies

```bash
npm install
```

### 2. Deploy the containerlab topology

```bash
clab deploy -t smart_grid.yaml    # adjust filename to your topology file
```

Verify containers are up:

```bash
docker ps --format 'table {{.Names}}\t{{.Status}}'
```

### 3. Install and start TPT daemons on RTUs

```bash
bash scripts/install-tpt.sh
```

This copies `tpt-daemon.py` to both RTU containers, installs Python 3, and launches the daemons with GOOSE publication and telemetry simulation enabled.  
Verify: `curl http://192.168.30.7:8850/health` and `curl http://192.168.30.6:8850/health`

### 3b. macOS (OrbStack / Docker Desktop): router not reachable from the host
On a Mac the container IPs (`192.168.30.x`) are not reachable from the host, so `ping` and `gnmic` run on the host fail. `ping-service.js` handles this by itself (`net-exec.js`): with `mplsNetwork.networkAccess.mode = "auto"` (default in `config.json`) it tries a host ping at start-up and, if that fails, runs ping and gnmic with `docker exec` inside the `gnmic` container (it sits on the management network and has both). The start-up log says which mode is in use ("Accesso ai router: …"). Force it with `NET_ACCESS=docker npm start` (or `host`). The `gnmic` container must be running; the host-side `gnmic` binary is then not needed. Note: on macOS `ping -W` is in milliseconds (the service uses the right value per platform).

### 4. Start the backend

```bash
node ping-service.js
# or: npm start
```

Expected output:
```
Ping service running on http://localhost:3000
Monitoring IPs: 192.168.30.2, 192.168.30.3, ...
```

### 5. Open the dashboard

```bash
open smart-grid.html
```

Or open `smart-grid.html` directly in any browser.

### After every `clab redeploy`

The management IPs are fixed in `SMART-GRID-DEMO/network.yaml` (`mgmt-ipv4`) and match `config.json`: nothing to sync.

---

## API Reference

All endpoints are on `ping-service.js` at `http://localhost:3000`.

### General

| Method | Path | Description |
|---|---|---|
| GET | `/health` | Service liveness: `{status: "ok", service: "ping-service"}` |
| GET | `/ping?ip=X.X.X.X` | ICMP to a whitelisted IP: `{ip, alive, timestamp}` |
| GET | `/api/cli` | Terminal capabilities: `enabled`, `tokenRequired`, allowed verbs and router names |
| POST | `/api/cli` | `{node, cmd}` → runs a **read-only** command on the router over SSH (`show`, `ping` with count ≤ 10, `traceroute`); configuration, admin, file, clear, tools, redirections and chaining are rejected; one command per router at a time, 20–35 s timeout, output capped. Optional token: `SMARTGRID_CLI_TOKEN` or `config.json` «cli.token» → header `X-CLI-Token`; `cli.enabled: false` turns it off |
| GET | `/api/topology` | Map topology from `config.json` «topology» (coordinates, tiers, links, L2 sites) plus node names, system IPs and roles; no credentials |

### gNMI (via gnmic container)

| Method | Path | Description |
|---|---|---|
| GET | `/gnmi/status` | gNMI service status: `{running, managed, external, pid, port, logs[]}` |
| GET | `/gnmi/start` | Spawn `node gnmi-service.js` as a child process |
| GET | `/gnmi/stop` | SIGTERM the managed gNMI service |
| GET | `/gnmic/node/:nodeId` | Live telemetry for a node (8 parallel gNMI queries). Returns: `{node, host, ts, interfaces[], ports[], isis{}, sr{}}` |

Valid `:nodeId` values: `mpls-dc1`, `mpls-dc2`, `mpls-acc1`, `mpls-acc2`, `mpls-a1-1`, `mpls-a1-2`, `mpls-a1-3`

The 8 queries issued per node:
1. All interfaces oper-state (`/state/router[*]/interface[*]/oper-state`)
2. Base router interface objects with IPs and counters
3. Physical port oper-states (`/state/port[port-id=*]/oper-state`)
4. IS-IS instance state
5. IS-IS level details
6. IS-IS interface adjacencies
7. SR policy summary
8. SR adjacency-SID table

### MPLS Health

| Method | Path | Description |
|---|---|---|
| GET | `/api/mpls/access-health` | Container liveness + RTU-facing port state for ACCESS1-1 and ACCESS1-3 |
| GET | `/api/mpls/link-health` | Port oper-states for all 7 nodes → per-link up/down/unknown status |

**`/api/mpls/access-health` response:**
```json
{
  "access1": {
    "nodeId": "mpls-a1-1",
    "containerRunning": true,
    "rtuPort": "1/1/c3/1",
    "rtuPortUp": true,
    "healthy": true,
    "ts": "…"
  },
  "access3": { … },
  "ts": "…"
}
```

`healthy = containerRunning && rtuPortUp !== false`  
`rtuPortUp = null` means gnmic was unreachable — treated as unknown, not failure.

**`/api/mpls/link-health` response:**
```json
{
  "ts": "…",
  "links": {
    "link-dc1-dc2": {
      "status": "up",
      "a": { "node": "mpls-dc1", "port": "1/1/c2/1", "state": "up" },
      "b": { "node": "mpls-dc2", "port": "1/1/c2/1", "state": "up" }
    },
    "link-a1-1-a1-2": {
      "status": "down",
      "a": { "node": "mpls-a1-1", "port": "1/1/c1/1", "state": "down" },
      "b": { "node": "mpls-a1-2", "port": "1/1/c1/1", "state": "down" }
    }
  }
}
```

Status logic: `down` if either endpoint is `"down"`; `up` if either is `"up"`; `unknown` if both are `null` (gnmic unreachable).

### Teleprotection (TPT)

All TPT endpoints proxy to both RTU daemons at `http://192.168.30.7:8850` and `http://192.168.30.6:8850`.

| Method | Path | Description |
|---|---|---|
| GET | `/api/tpt/status` | Combined status from both RTUs |
| GET | `/api/tpt/log` | Last 50 GOOSE messages from both RTUs |
| POST | `/api/tpt/start` | Start GOOSE publication on both RTUs |
| POST | `/api/tpt/stop` | Stop GOOSE publication on both RTUs |
| POST | `/api/tpt/trip` | Assert trip on RTU1 |
| POST | `/api/tpt/clear` | De-assert trip on both RTUs |

---

## Configuration

### `config.json` — single source of truth

```json
{
  "services": {
    "pingService":     { "port": 3000 },
    "mplsGnmiService": { "port": 3002 }
  },
  "mplsRtus": {
    "rtu1": { "host": "192.168.30.7", "name": "RTU1", "tptPort": 8850,
              "accessNode": "mpls-a1-1", "gooseHost": "192.168.100.3", "peerHost": "192.168.100.4" },
    "rtu2": { "host": "192.168.30.6", "name": "RTU2", "tptPort": 8850,
              "accessNode": "mpls-a1-3", "gooseHost": "192.168.100.4", "peerHost": "192.168.100.3" }
  },
  "mplsNetwork": {
    "credentials": { "username": "admin", "password": "NokiaSros1!" },
    "insecure": true,
    "gnmicContainer": "gnmic",
    "gnmicBinary": "/app/gnmic",
    "nodes": { "mpls-dc1": { … }, … },
    "infrastructure": { "gnmic": { … }, "gnmi-relay": { … } }
  },
  "grid": {
    "cityDemandMW": 2800,
    "transmissionUnits": 4,
    "transmissionLossPerUnitPct": 25
  }
}
```

**`topology` section:** single source of the network map used by `pce.html` and `services.html` (`map` coordinates on the 880×548 canvas, `tiers`, `links` L1–L8 with speed in Gbps) and of the sites allowed for L2 services (`sites`: access router, port towards the RTU, RTU interface, short name used in LSP names, RTU position on the map). `services.js` reads the sites from here. To add a site, add it under `topology.sites` and restart the backend. `topology.scada` describes the SCADA ↔ RTU service shown in `services.html` (uplinks, first = primary; RTUs, with `served` = VPRN configured on the access router).

The frontend fetches this via `/api/config` (served by ping-service). Both `pingServiceUrl` and all node IPs/ports are read from this file at runtime — nothing is hard-coded in the frontend.

### Enabling gNMI on an SR-OS node

SR-OS srsim nodes require explicit gRPC configuration in their startup config (`/home/sros/chroot/cf3:/config.cfg`). Add this block inside `system {}`, after `dns {}` and before `management-interface {}`:

```
grpc {
    admin-state enable
    allow-unsecure-connection
    gnmi { admin-state enable; auto-config-save true }
    gnoi { cert-mgmt { admin-state enable } file { admin-state enable } system { admin-state enable } }
    md-cli { admin-state enable }
    rib-api { admin-state enable }
}
```

Then restart the container. gRPC becomes available in ~60–90 s.

---

## Monitoring Loops

| Loop | Interval | Trigger | Effect |
|---|---|---|---|
| **Access node health** | 10 s | `startTransmissionMonitoring()` | GET `/api/mpls/access-health` → set all transmission units alive/dead → recalculate city power → update teleprotection fault indicators |
| **Link health** | 15 s | `startLinkMonitoring()` | GET `/api/mpls/link-health` → toggle `.mpls-link-fault` class on each `<line>` element |
| **Animation loop** | rAF (~60 fps) | `animate()` | Add noise to solar/wind output, call `updateDisplay()` |
| **gNMI status** | 5 s | `initGnmiController()` IIFE | GET `/gnmi/status` → update header pill LED and label |
| **Node telemetry** | on demand | click on node | GET `/gnmic/node/:id` → render popup with port grid, interfaces, IS-IS, SR |

**Null-guard behaviour:** The first access-health response can arrive after the page load. `_mplsAccessAlive` is initialised to `null`; `_applyMplsTransmissionState()` returns immediately if it is still `null`, preserving the default `alive: true` state for all transmission units until real data arrives.

**Error behaviour:** On a failed fetch, the previous cached state is kept. The dashboard never flips to "fault" on a transient network error — a link must explicitly report `down` to trigger the fault class.

---

## Teleprotection (IEC 61850 GOOSE)

### tpt-daemon.py

Runs inside each RTU container. Implements a complete IEC 61850-8-1 GOOSE state machine:

- **Transport**: UDP unicast, port 61850
- **Encoding**: BER (Basic Encoding Rules), context-specific IMPLICIT tags
- **Dataset**: 4 entries — `Tr` (trip BOOLEAN), `Cs` (command BOOLEAN), `V` (voltage FLOAT32), `I` (current FLOAT32)
- **Retransmission schedule** (IEC 61850-8-1 §8.3.3): on state change → T1=2 ms (×2), T2=10 ms, T3=100 ms (×2), then steady-state T0=1000 ms heartbeat
- `stNum` increments on every trip/clear; `sqNum` increments on every retransmit burst

**Telemetry simulation** (`--sim-telemetry`):
- Voltage oscillates ±2% at 0.3 Hz (normal)
- Current oscillates ±10% at 0.5 Hz (normal)
- On trip: voltage sags to 0.35 p.u., current spikes to 2.8 p.u.

**HTTP API** (port 8850):

| Endpoint | Description |
|---|---|
| GET `/status` or `/health` | Full state: local/peer IPs, pub_running, trip_asserted, V/I readings, stNum, sqNum, peer liveness, peer last values |
| GET `/log` | Last 50 decoded received GOOSE PDUs |
| POST `/start` | Begin GOOSE publication |
| POST `/stop` | Stop publication |
| POST `/trip` | Assert trip (increments stNum, triggers burst) |
| POST `/clear` | De-assert trip |
| POST `/telemetry` | Override V/I values: `{"voltage_pu": 1.02, "current_pu": 0.95}` |
| GET `/load` | Background-load generator: target, measured tx/rx pkt/s and Mbit/s, loss, one-way delay, jitter, stop reason |
| POST `/load/start` | `{"mbps": 8}` or `{"pps": 800, "size": 1472}` (+ optional `"seconds": N`); the rate is clamped to the safety cap |
| POST `/load/stop` | Stop the background load (final: it will not resume by itself) |

### Background traffic between RTU1 and RTU2

The GOOSE heartbeat alone is ~1 packet/s, i.e. **~1.4 kbit/s per direction** — the VPLS 100 path (RTU1 eth1 ↔ ACCESS1-1 ↔ ACCESS1-2 ↔ ACCESS1-3 ↔ RTU2 eth1) is practically empty. `tpt-daemon.py` therefore includes a load generator (UDP port **61851**, independent of GOOSE, standard library only) that adds a paced, sequence-numbered flow in each direction.

```bash
./scripts/traffic-load.sh profile high        # low = 2, medium = 6, high = 10 Mbit/s per direction
./scripts/traffic-load.sh start 8 1472        # custom: Mbit/s [payload bytes]
./scripts/traffic-load.sh status              # measured rates, loss, delay, GOOSE health
./scripts/traffic-load.sh measure 10          # independent check from the eth1 kernel counters
./scripts/traffic-load.sh stop
python3 scripts/test_load_generator.py        # unit tests (loopback only, ~60 s)
```
Daemon flags for a load that starts with the daemon: `--load-mbps 10 [--load-size 1472] [--load-max-pps 900]`.

**Measured on this lab (SR-SIM 25.10)** — what the numbers mean:
- Baseline: 1.4 kbit/s. With the *high* profile: **10.0 Mbit/s of payload = 10.7 Mbit/s of Ethernet frames per direction**, ~12 Mbit/s on every router port on the path, **0 % loss**, one-way delay ~1 ms.
- The routers forward at most **~1000 packets/s per ingress port, whatever the packet size or the number of flows** (tested with 200 B–1472 B, 1–2 flows: always 1000 pkt/s delivered, the rest dropped inside SR-SIM before the port counters; SAP queues show no drops, the containers are not CPU-limited). So the bandwidth ceiling is `1000 × packet size`: with the 1514 B SAP ports that is **~12 Mbit/s**.
- The limit is per ingress port, not per node: TP traffic (via `c3/1`) and SCADA traffic (via `c2/1`) crossing ACCESS1-1 together were both lossless (1210 pkt/s in total).
- The GOOSE heartbeat shares the access port with the load, so the generator is capped at **900 pkt/s** (≈ 10.6 Mbit/s payload) and pauses itself if the peer's GOOSE is silent for 10 s (link/node failure, or the load starving it). It resumes by itself after 5 s of regular GOOSE — at most 3 times in 10 minutes — and an explicit stop is never undone.
- To go beyond ~12 Mbit/s the packets must be bigger: raise the SAP port MTU (`1/1/c3/1` on ACCESS1-1 and ACCESS1-3 is 1514) and the VPLS 100 service MTU. Network ports (8936 B) and the RTU `eth1` (9500 B) already allow jumbo frames; with 9000 B packets the same 1000 pkt/s would carry ~70 Mbit/s. This is a router configuration change and has **not** been applied.

**Deploying a new `tpt-daemon.py`:** the file bind-mounted into the containers is `SMART-GRID-DEMO/scripts/tpt-daemon.py` (see `network.yaml`), *not* `scripts/` of this repo, and `install-tpt.sh` skips the copy when a file is already there. Copy it in place (`cat scripts/tpt-daemon.py > ../SMART-GRID-DEMO/scripts/tpt-daemon.py`, same inode), check it *inside* the container (`docker exec RTU1 grep -c load/start /app/tpt-daemon.py`), then restart the two daemons (a running Python process keeps the old code in memory). A restart stops the load: start it again with `traffic-load.sh`.

### Fault indicator in the dashboard

The ACCESS1-1 ↔ RTU1 link state (`access1.rtuPortUp`) is checked after every access-health poll:
- `rtuPortUp === false` → `tp-comm-line-a` gets `.tp-comm-line-fault` (red, blinking), the `tp-fault-a11-rtu` SVG group becomes visible, GOOSE pulse animations are hidden
- `rtuPortUp === null` → no change (gnmic unavailable, treated as unknown)
- `rtuPortUp === true` → normal state restored

---

## Scripts

### `scripts/install-tpt.sh`

Deploys `tpt-daemon.py` to both RTU containers and starts the daemons.

```bash
bash scripts/install-tpt.sh
```

Steps: checks Docker + containers running → installs Python 3 → copies and chmod daemon → kills previous instances → launches with `--auto-start --sim-telemetry` → verifies HTTP health endpoints.

### `scripts/traffic-load.sh`

Starts/stops/measures the RTU1 ↔ RTU2 background load through the daemon API (same `docker exec … wget` transport as `ping-service.js`). See *Background traffic between RTU1 and RTU2* above.


## File Structure

```
SmartGrid-Nokia-Dashboard/
├── config.json              # Single source of truth: nodes, links, RTUs, grid params
├── smart-grid.html          # Dashboard UI: SVG topology + all panels + popups
├── smart-grid.css           # Styles: zones, links, fault states, popups, teleprotection
├── smart-grid.js            # Frontend: SmartGrid class + DraggableTopology + IIFEs
│                            #   IIFEs: initGnmiController, initDc1Popup, initDc2Popup,
│                            #          initA11Popup, security toggle, TPT control panel
├── ping-service.js          # Backend (port 3000): gNMI orchestration, health monitoring,
│                            #   TPT proxy, MPLS link/access health endpoints
├── turbine-control.js       # Turbine blade animation helper
├── turbine-styles.css       # Turbine SVG styles
├── lab.yaml                 # Containerlab topology definition (reference)
├── scripts/
│   ├── install-tpt.sh       # Deploy tpt-daemon.py to RTU containers
│   └── tpt-daemon.py        # IEC 61850 GOOSE daemon (runs in RTU containers)
├── Avvia Dashboard.command  # macOS double-click launcher
├── package.json             # npm start → node ping-service.js
├── proto/                   # gNMI + gNMI_ext protobuf definitions (legacy)
├── gnmi-service.js          # Legacy SR Linux gNMI service (not used in MPLS lab)
└── archive/                 # Previous versions of source files
```

---

## Troubleshooting

### All link statuses show `unknown`

gnmic is not reachable or the gNMI port on SR-OS nodes is not enabled.

```bash
# Check gnmic container is running
docker ps | grep gnmic

# Test a direct port query
docker exec -i gnmic /app/gnmic \
  -a 192.168.30.11:57400 -u admin -p NokiaSros1! --insecure \
  get --path '/state/port[port-id=1/1/c1/1]/oper-state' --format json
```

If gNMI is not enabled on the SR-OS node, patch its startup config and restart:
```bash
# Copy config with gRPC block, then restart
docker restart ACCESS1-1
# Wait ~90 s for gRPC to become available
```

### `access-health` returns `containerRunning: false`

The container name in `config.json` (`mplsNetwork.nodes.*.name`) must exactly match the Docker container name shown by `docker ps`. For srsim nodes the container name is the `name` field in the containerlab topology (e.g. `ACCESS1-1`), not the topology key with prefix stripped.

### Fault indicator shows but link is actually up

The port may be reported `down` due to a connector breakout mismatch. Check:
```bash
# Verify port oper-state directly
docker exec -i gnmic /app/gnmic -a 192.168.30.11:57400 -u admin -p NokiaSros1! --insecure \
  get --path '/state/port[port-id=*]/oper-state' --format json | grep -A2 'port-id'
```

### RTU TPT daemon not responding

```bash
# Re-run installer
bash scripts/install-tpt.sh

# Manual check inside container
docker exec clab-smart_grid-rtu1 curl -s http://192.168.100.3:8850/health
```

### Dashboard shows wrong link states after lab redeploy

The routers are still booting (SR-SIM needs several minutes) or the backend lost its gNMI subscriptions. Check with `./lab.sh status` from the repository root, then restart the backend: `systemctl --user restart smartgrid` (or stop and rerun `bash start-all.sh`).

---

## Security Notes

This is a lab/demo environment:
- gNMI credentials are in `config.json` in plain text
- TLS is disabled (`insecure: true`) — no certificate verification
- CORS allows all origins
- No authentication on any API endpoint

Do not expose port 3000 outside the lab network.

---

## LSP SR-TE sulla mappa «MPLS Network»

La sezione mostra il **percorso reale** degli LSP SR-TE della teleprotezione (ACCESS1-1 → ACCESS1-3, `to-ACCESS1-3`, e il ritorno `TO-ACCESS1-1`), con lo stesso stile e gli stessi dati dell'Agentic IP Lab: alone viola, dash animati nel verso del traffico con frecce, **hop numerati**, ritorno tratteggiato, **percorso precedente** in rosso puntinato per 30 s dopo un cambio, barra riassuntiva (nome LSP, ruolo principale/standby, stato, hop, ritorno, causa dell'ultimo cambio) e legenda.

- **Dati:** `GET /api/mpls/srte-lsp` legge via gNMI, per ciascun PE, lo stato dell'LSP e gli **hop effettivi del percorso attivo** (`mpls/actual-route-hop-list`, collegata all'LSP dall'indice `ar-hop-list-index`). Gli indirizzi di sistema dei router (`mplsNetwork.nodes.*.systemIp` in `config.json`) servono a convertire il router-id in nodo del disegno; con la riduzione dello stack di etichette i salti mancanti sono completati con il percorso a meno hop. La risposta include `hops`/`nodes` (primo LSP, campi storici invariati), `lsps` (entrambi i versi) e `changes` (cronologia dei cambi di percorso, in memoria, dal primo campione). Cache di 3 s.
- **Disegno:** non ci sono più percorsi fissi: il percorso segue gli hop letti dal router (anello d'accesso, aggregazione o altro). Polling ogni 5 s.
- **Compatibilità:** con un `ping-service` precedente (senza `hops`) la mappa ripiega sul disegno dedotto dal tipo di percorso attivo e lo dichiara nella barra («percorso DEDOTTO dal tipo»): riavviare `ping-service.js` per avere i dati reali.
- **Dimensione della topologia:** `max-width` della regola `.mpls-diagram` in `smart-grid.css` (ora 1500 px, centrata; sotto ~1500 px di schermo occupa tutta la larghezza). La barra LSP e la legenda (`.mpls-lspbar`, `.mpls-lsp-legend`) hanno lo stesso limite.
- La cronologia dei cambi si costruisce mentre la pagina (o altri client) interroga l'API: se nessuno la legge non registra i cambi.

