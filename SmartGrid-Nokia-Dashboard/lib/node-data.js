// lib/node-data.js — dati di un nodo letti via gNMI (porte, IS-IS, LSP, servizi).
// Estratto da ping-service.js senza modifiche alla logica.
const http = require('http');
const fs = require('fs');
const { exec, spawn } = require('child_process');
const url = require('url');
const path = require('path');
const { CONFIG, PORT, ALLOWED_IPS, MPLS_CFG, NET, GNMIC_CREDS } = require('./context');
const { gnmicGet, gnmicSet, gnmicGetSafe, SRTE_ENDS, srteVal, SRTE_HIST, _srteCache, readSrteLsp, trackSrteChange, getSrteLspSnapshot, createSemaphore, _isisSem, gnmicGetIsisAdj } = require('./gnmi');

// Fetch live telemetry for a MPLS node via gnmic.
// Returns { node, host, ts, interfaces[], ports[], isis{} }
async function fetchGnmicNodeData(nodeId) {
    const nodeCfg = (MPLS_CFG.nodes || {})[nodeId];
    if (!nodeCfg) throw new Error(`Unknown node: ${nodeId}`);

    const host     = nodeCfg.host;
    const gnmiPort = nodeCfg.gnmiPort || 57400;

    // Run all eight queries in parallel.
    // Queries 1-3: gnmicGetSafe (1 retry, 1 s delay).
    // Queries 4-5: lightweight scalars — single attempt, fall back to [].
    // Queries 6-8: heavier nested objects (adjacency lists) — 2 retries with
    //              800 ms gap so a transient Nokia SR OS throttle doesn't lose data.
    const [
        ifaceStateUpdates, ifaceFullUpdates, portUpdates,
        isisOperUpdates, isisLevelUpdates, isisIfaceUpdates,
        srPoliciesUpdates, srAdjSidUpdates
    ] = await Promise.all([
        // 1. All routers, all interfaces, oper-state only
        gnmicGetSafe(host, gnmiPort, '/state/router[router-name=*]/interface[interface-name=*]/oper-state'),
        // 2. Base router, full interface objects (includes primary IP)
        gnmicGetSafe(host, gnmiPort, '/state/router[router-name=Base]/interface[interface-name=*]'),
        // 3. Physical port oper-states
        gnmicGetSafe(host, gnmiPort, '/state/port[port-id=*]/oper-state'),
        // 4. IS-IS instance overall oper-state (scalar — lightweight)
        gnmicGetSafe(host, gnmiPort, '/state/router[router-name=Base]/isis[isis-instance=1]/oper-state', 1, 600),
        // 5. IS-IS level info (LSP counts, overload status)
        gnmicGetSafe(host, gnmiPort, '/state/router[router-name=Base]/isis[isis-instance=1]/level[level-number=*]', 1, 600),
        // 6. IS-IS interfaces + adjacencies — heaviest query; throttled by global
        //    _isisSem (max 2 across all nodes) + 2 retries × 900 ms
        gnmicGetIsisAdj(host, gnmiPort, '/state/router[router-name=Base]/isis[isis-instance=1]/interface[interface-name=*]'),
        // 7. Segment Routing policies summary
        gnmicGetSafe(host, gnmiPort, '/state/router[router-name=Base]/segment-routing', 1, 600),
        // 8. SR adjacency-SIDs — also throttled by _isisSem
        gnmicGetIsisAdj(host, gnmiPort, '/state/router[router-name=Base]/isis[isis-instance=1]/interface[interface-name=*]/adjacency[adjacency-index=*]/sr-ipv4')
    ]);

    // Build interface map: key = "routerName|ifaceName"
    // Seed from query 1 (all routers, oper-state scalar)
    const ifaceMap = {};
    for (const upd of ifaceStateUpdates) {
        const routerM = upd.Path.match(/router\[router-name=([^\]]+)\]/);
        const ifaceM  = upd.Path.match(/interface\[interface-name=([^\]]+)\]/);
        if (!routerM || !ifaceM) continue;
        const key = `${routerM[1]}|${ifaceM[1]}`;
        const val = Object.values(upd.values)[0];
        ifaceMap[key] = {
            router:    routerM[1],
            name:      ifaceM[1],
            operState: typeof val === 'string' ? val : 'unknown',
            ipv4:      '',
            inPkts:    null,
            outPkts:   null
        };
    }

    // Enrich from query 2 (Base router full objects) — adds IP + counters
    for (const upd of ifaceFullUpdates) {
        const routerM = upd.Path.match(/router\[router-name=([^\]]+)\]/);
        const ifaceM  = upd.Path.match(/interface\[interface-name=([^\]]+)\]/);
        if (!routerM || !ifaceM) continue;
        const key = `${routerM[1]}|${ifaceM[1]}`;
        const obj = Object.values(upd.values)[0];
        if (!ifaceMap[key]) {
            ifaceMap[key] = { router: routerM[1], name: ifaceM[1],
                              operState: 'unknown', ipv4: '', inPkts: null, outPkts: null };
        }
        const entry = ifaceMap[key];
        // oper-state (may override the scalar from query 1)
        if (obj['oper-state']) entry.operState = obj['oper-state'];
        // Primary IPv4 address
        const pri = obj.ipv4 && obj.ipv4.primary;
        if (pri && pri['oper-address']) entry.ipv4 = pri['oper-address'];
        // Packet counters
        const stats = obj.ipv4 && obj.ipv4.statistics;
        if (stats) {
            entry.inPkts  = parseInt(stats['in-packets'],  10) || 0;
            entry.outPkts = parseInt(stats['out-packets'], 10) || 0;
        }
    }

    // Build port list from query 3
    const ports = portUpdates.map(upd => {
        const portM = upd.Path.match(/port\[port-id=([^\]]+)\]/);
        const state = Object.values(upd.values)[0];
        return {
            portId:    portM ? portM[1] : '?',
            operState: typeof state === 'string' ? state : 'unknown'
        };
    }).sort((a, b) => {
        // Natural sort: A/ ports first, then 1/1/c* numerically
        const aIsAlpha = a.portId.startsWith('A/') || a.portId.startsWith('B/');
        const bIsAlpha = b.portId.startsWith('A/') || b.portId.startsWith('B/');
        if (aIsAlpha !== bIsAlpha) return aIsAlpha ? 1 : -1;
        return a.portId.localeCompare(b.portId, undefined, { numeric: true });
    });

    // ── Parse IS-IS data ──────────────────────────────────────────────
    // Overall oper-state
    const isisOperState = isisOperUpdates.length > 0
        ? (String(Object.values(isisOperUpdates[0].values)[0]) || 'unknown')
        : 'unknown';

    // Level info: { level: 1|2, lsps: N, overload: 'not-in-overload'|... }
    const isisLevels = isisLevelUpdates.map(upd => {
        const lvlM = upd.Path.match(/level\[level-number=(\d+)\]/);
        const obj  = Object.values(upd.values)[0] || {};
        return {
            level:    lvlM ? parseInt(lvlM[1], 10) : 0,
            lsps:     typeof obj.lsps === 'number' ? obj.lsps : 0,
            overload: (obj.overload && obj.overload.status) || 'unknown'
        };
    }).sort((a, b) => a.level - b.level);

    // Interfaces + adjacencies
    const isisInterfaces = isisIfaceUpdates.map(upd => {
        const ifaceM = upd.Path.match(/interface\[interface-name=([^\]]+)\]/);
        const obj    = Object.values(upd.values)[0] || {};
        const adjs   = (obj.adjacency || []).map(a => ({
            index:            a['adjacency-index'],
            level:            a.level             || '—',
            operState:        a['oper-state']      || 'unknown',
            neighborIp:       (a.neighbor && a.neighbor.ipv4)         || '—',
            neighborSystemId: (a.neighbor && a.neighbor['system-id']) || '—',
            uptime:           typeof a.uptime === 'number' ? a.uptime : null
        }));
        return {
            name:        ifaceM ? ifaceM[1] : '?',
            operState:   obj['oper-state'] || 'unknown',
            adjacencies: adjs
        };
    });

    // ── Parse Segment Routing data ────────────────────────────────────
    // Query 7: SR policies summary from the segment-routing root object
    let srPolicies = null;
    if (srPoliciesUpdates.length > 0) {
        const srRoot = Object.values(srPoliciesUpdates[0].values)[0] || {};
        const pol = srRoot['sr-policies'] || {};
        srPolicies = {
            ttmPreferences:           pol['ttm-preferences']             ?? null,
            bindingSidsAllocated:     pol['binding-sids-allocated']      ?? 0,
            srv6BindingSidsAllocated: pol['srv6-binding-sids-allocated'] ?? 0,
            activeBgpPolicies:        pol['active-bgp-policies']         ?? 0,
            activeStaticLocalPolicies:pol['active-static-local-policies']?? 0,
            bgpPolicies:              pol['bgp-policies']                ?? 0,
            staticLocalPolicies:      pol['static-local-policies']       ?? 0,
            staticNonLocalPolicies:   pol['static-non-local-policies']   ?? 0
        };
    }

    // Query 8: SR adjacency-SIDs keyed by interface+adj-index
    const srAdjSids = srAdjSidUpdates.map(upd => {
        const ifaceM = upd.Path.match(/interface\[interface-name=([^\]]+)\]/);
        const adjM   = upd.Path.match(/adjacency\[adjacency-index=(\d+)\]/);
        const obj    = Object.values(upd.values)[0] || {};
        const lfa    = obj['sr-lfa-info'] || {};
        return {
            ifaceName:   ifaceM ? ifaceM[1] : '?',
            adjIndex:    adjM   ? parseInt(adjM[1], 10) : 0,
            sidType:     obj['sid-type']      || 'unknown',
            sidValue:    obj['sid-value']     ?? null,
            sidProtected:obj['sid-protected'] ?? false,
            backupType:  lfa['backup-lfa-protection-type'] || '—',
            backupIp:    lfa['backup-path-ip']             || '—'
        };
    });

    return {
        node:       nodeCfg.name || nodeId,
        nodeId,
        host,
        gnmiPort,
        ts:         new Date().toISOString(),
        interfaces: Object.values(ifaceMap),
        ports,
        isis: {
            operState:  isisOperState,
            instance:   1,
            levels:     isisLevels,
            interfaces: isisInterfaces
        },
        sr: {
            policies: srPolicies,
            adjSids:  srAdjSids
        }
    };
}

module.exports = { fetchGnmicNodeData };
