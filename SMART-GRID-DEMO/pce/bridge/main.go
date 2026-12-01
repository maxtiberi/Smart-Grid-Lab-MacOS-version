// pce-bridge — traduce l'API gRPC di Pola in REST + SSE per la dashboard Smart-Grid.
//
// Gira dentro il container di Pola (gRPC su 127.0.0.1:50051) ed espone HTTP su :8090.
// Compito, oltre alla traduzione:
//   - tiene un REGISTRO delle policy create tramite API (per nome): SR OS non restituisce il colore,
//     quindi Pola non le sa ritrovare per (colore, endpoint); il bridge le identifica per nome/PLSP-ID;
//   - le RIAPPLICA se Pola riparte e le ha perse (le policy dinamiche non sopravvivono a polad);
//   - non tocca mai le LSP non create da lui (teleprotezione dell'Agentic IP Lab);
//   - calcola gli eventi (sessioni, LSP, link) confrontando istantanee successive.
//
// Compilato da pce/bridge/build.sh dentro l'albero sorgente di Pola (usa il suo pacchetto gRPC generato).
package main

import (
	"container/heap"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net/http"
	"net/netip"
	"os"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	pb "github.com/nttcom/pola/api/pola/v1"
	"google.golang.org/grpc"
	"google.golang.org/grpc/credentials/insecure"
)

// ───────────────────────────── configurazione ─────────────────────────────

func env(k, d string) string {
	if v := os.Getenv(k); v != "" {
		return v
	}
	return d
}

var (
	polaAddr     = env("POLA_ADDR", "127.0.0.1:50051")
	listenAddr   = env("BRIDGE_LISTEN", ":8090")
	registryPath = env("BRIDGE_REGISTRY", "/pola/bridge-registry.json")
	asn          = uint32(65000)
	pollEvery    = 2 * time.Second
	reapplyGrace = 15 * time.Second // dopo una create/delete non si riconcilia lo stesso nome
)

var nameRe = regexp.MustCompile(`^[A-Za-z0-9._-]{1,40}$`)

// ───────────────────────────── modello esposto ─────────────────────────────

type Metrics struct {
	IGP   uint32 `json:"igp,omitempty"`
	TE    uint32 `json:"te,omitempty"`
	Delay uint32 `json:"delay_us,omitempty"`
}

type Node struct {
	ID       string   `json:"id"` // hostname
	RouterID string   `json:"router_id"`
	SystemIP string   `json:"system_ip,omitempty"`
	SID      uint32   `json:"node_sid,omitempty"`
	SRGB     []uint32 `json:"srgb,omitempty"`
	Up       bool     `json:"up"`
}

type Link struct {
	ID    string  `json:"id"`
	A     string  `json:"a"`
	B     string  `json:"b"`
	AIP   string  `json:"a_ip"`
	BIP   string  `json:"b_ip"`
	AB    Metrics `json:"ab"`
	BA    Metrics `json:"ba"`
	AdjAB uint32  `json:"adj_sid_ab,omitempty"`
	AdjBA uint32  `json:"adj_sid_ba,omitempty"`
	Up    bool    `json:"up"`
}

type Session struct {
	Peer      string `json:"peer"`
	Node      string `json:"node,omitempty"`
	State     string `json:"state"`
	Sync      string `json:"sync"`
	UptimeSec int64  `json:"uptime_s"`
	PccType   string `json:"pcc_type,omitempty"`
	Keepalive uint32 `json:"keepalive,omitempty"`
	Dead      uint32 `json:"dead_timer,omitempty"`
}

type Segment struct {
	SID   string `json:"sid"`
	Kind  string `json:"kind"` // node | adj | other
	Node  string `json:"node,omitempty"`
	Peer  string `json:"to,omitempty"` // per le adiacenze: nodo remoto
	Label string `json:"label"`
}

type Policy struct {
	Name       string    `json:"name"`
	PlspID     uint32    `json:"plsp_id"`
	Peer       string    `json:"peer"`
	Headend    string    `json:"headend"`
	Endpoint   string    `json:"endpoint"`
	HeadendIP  string    `json:"headend_ip"`
	EndpointIP string    `json:"endpoint_ip"`
	State      string    `json:"state"`
	Type       string    `json:"type"` // dynamic | explicit | reported
	Metric     string    `json:"metric,omitempty"`
	Color      uint32    `json:"color,omitempty"`
	Preference uint32    `json:"preference,omitempty"`
	Segments   []Segment `json:"segments"`
	Hops       []string  `json:"hops"`    // percorso stimato (node IDs), SID espansi sul TED
	Owner      string    `json:"owner"`   // bridge | pola | pcc
	Managed    bool      `json:"managed"` // creata dal bridge: si può cancellare dall'API
	Waypoints  []string  `json:"waypoints,omitempty"`
	CreatedAt  string    `json:"created_at,omitempty"`
}

type Snapshot struct {
	TS         string    `json:"ts"`
	PolaUp     bool      `json:"pola_up"`
	Error      string    `json:"error,omitempty"`
	TEDEnabled bool      `json:"ted_enabled"`
	Sessions   []Session `json:"sessions"`
	Policies   []Policy  `json:"policies"`
	Nodes      []Node    `json:"nodes"`
	Links      []Link    `json:"links"`
}

type Event struct {
	Seq   int    `json:"seq"`
	TS    string `json:"ts"`
	Type  string `json:"type"`  // session | lsp | link | node | api | reapply | bridge
	Level string `json:"level"` // info | warn | error
	Msg   string `json:"msg"`
}

// ───────────────────────────── registro ─────────────────────────────

// PolicyRequest è ciò che l'utente (o uno scenario) chiede e il bridge ricorda.
type PolicyRequest struct {
	Name       string   `json:"name"`
	Headend    string   `json:"headend"`         // hostname del TED o IP
	Endpoint   string   `json:"endpoint"`        // idem
	Color      uint32   `json:"color,omitempty"` // 0 = assegnato dal bridge
	Preference uint32   `json:"preference,omitempty"`
	Metric     string   `json:"metric,omitempty"`    // igp | te | delay | hopcount  → policy dinamica
	Waypoints  []string `json:"waypoints,omitempty"` // hostname o IP, solo dinamica
	Segments   []string `json:"segments,omitempty"`  // SID di nodo (es. "20003"), solo esplicita
	CreatedAt  string   `json:"created_at,omitempty"`
}

type registry struct {
	mu      sync.Mutex
	path    string
	Entries map[string]*PolicyRequest `json:"entries"`
	lastOp  map[string]time.Time
}

func newRegistry(path string) *registry {
	r := &registry{path: path, Entries: map[string]*PolicyRequest{}, lastOp: map[string]time.Time{}}
	if b, err := os.ReadFile(path); err == nil {
		if err := json.Unmarshal(b, r); err != nil {
			log.Printf("registro illeggibile (%v): riparto vuoto", err)
			r.Entries = map[string]*PolicyRequest{}
		}
	}
	if r.Entries == nil {
		r.Entries = map[string]*PolicyRequest{}
	}
	return r
}

func (r *registry) saveLocked() {
	b, _ := json.MarshalIndent(r, "", "  ")
	tmp := r.path + ".tmp"
	if err := os.WriteFile(tmp, b, 0o644); err == nil {
		_ = os.Rename(tmp, r.path)
	} else {
		log.Printf("registro non salvato: %v", err)
	}
}

// ───────────────────────────── stato del bridge ─────────────────────────────

type Bridge struct {
	cli pb.PCEServiceClient
	reg *registry

	mu       sync.RWMutex
	snap     Snapshot
	snapJSON []byte
	nodes    map[string]*Node // ricordati anche quando spariscono dal TED
	links    map[string]*Link
	prevSess map[string]Session
	prevPol  map[string]Policy
	first    bool
	lastSig  string
	linkUp   map[string]bool
	nodeUp   map[string]bool

	evMu    sync.Mutex
	events  []Event
	seq     int
	clients map[chan []byte]struct{}
}

func (b *Bridge) emit(typ, level, format string, a ...any) {
	b.evMu.Lock()
	b.seq++
	e := Event{Seq: b.seq, TS: time.Now().Format(time.RFC3339), Type: typ, Level: level, Msg: fmt.Sprintf(format, a...)}
	b.events = append(b.events, e)
	if len(b.events) > 300 {
		b.events = b.events[len(b.events)-300:]
	}
	data, _ := json.Marshal(e)
	msg := []byte("event: pce\ndata: " + string(data) + "\n\n")
	for c := range b.clients {
		select {
		case c <- msg:
		default:
		}
	}
	b.evMu.Unlock()
	log.Printf("[%s] %s", typ, e.Msg)
}

func (b *Bridge) broadcastState(js []byte) {
	msg := []byte("event: state\ndata: " + string(js) + "\n\n")
	b.evMu.Lock()
	for c := range b.clients {
		select {
		case c <- msg:
		default:
		}
	}
	b.evMu.Unlock()
}

// ───────────────────────────── utilità ─────────────────────────────

func addrStr(bs []byte) string {
	a, ok := netip.AddrFromSlice(bs)
	if !ok {
		return ""
	}
	return a.Unmap().String()
}

func ip4(s string) ([]byte, error) {
	a, err := netip.ParseAddr(s)
	if err != nil {
		return nil, err
	}
	return a.Unmap().AsSlice(), nil
}

func metricName(t pb.MetricType) string {
	switch t {
	case pb.MetricType_METRIC_TYPE_IGP:
		return "igp"
	case pb.MetricType_METRIC_TYPE_TE:
		return "te"
	case pb.MetricType_METRIC_TYPE_DELAY:
		return "delay"
	case pb.MetricType_METRIC_TYPE_HOPCOUNT:
		return "hopcount"
	}
	return ""
}

func metricType(s string) (pb.MetricType, bool) {
	switch strings.ToLower(s) {
	case "igp":
		return pb.MetricType_METRIC_TYPE_IGP, true
	case "te":
		return pb.MetricType_METRIC_TYPE_TE, true
	case "delay":
		return pb.MetricType_METRIC_TYPE_DELAY, true
	case "hopcount":
		return pb.MetricType_METRIC_TYPE_HOPCOUNT, true
	}
	return 0, false
}

func stateName(s pb.SRPolicyState) string {
	switch s {
	case pb.SRPolicyState_SR_POLICY_STATE_DOWN:
		return "down"
	case pb.SRPolicyState_SR_POLICY_STATE_UP:
		return "up"
	case pb.SRPolicyState_SR_POLICY_STATE_ACTIVE:
		return "active"
	}
	return "unknown"
}

func sessionStateName(s pb.SessionState) string {
	switch s {
	case pb.SessionState_SESSION_STATE_UP:
		return "up"
	case pb.SessionState_SESSION_STATE_TCP_PENDING:
		return "tcp-pending"
	case pb.SessionState_SESSION_STATE_OPEN_WAIT:
		return "open-wait"
	case pb.SessionState_SESSION_STATE_KEEP_WAIT:
		return "keep-wait"
	}
	return "idle"
}

func syncName(s pb.LspDbSyncState) string {
	switch s {
	case pb.LspDbSyncState_LSP_DB_SYNC_STATE_PENDING:
		return "pending"
	case pb.LspDbSyncState_LSP_DB_SYNC_STATE_ONGOING:
		return "ongoing"
	case pb.LspDbSyncState_LSP_DB_SYNC_STATE_FINISHED:
		return "finished"
	}
	return "unknown"
}

func linkKey(n1, ip1, n2, ip2 string) string {
	x, y := n1+"/"+ip1, n2+"/"+ip2
	if x > y {
		x, y = y, x
	}
	return x + "~" + y
}

func metricsOf(l *pb.LsLink) Metrics {
	var m Metrics
	for _, x := range l.GetMetrics() {
		switch x.GetType() {
		case pb.MetricType_METRIC_TYPE_IGP:
			m.IGP = x.GetValue()
		case pb.MetricType_METRIC_TYPE_TE:
			m.TE = x.GetValue()
		case pb.MetricType_METRIC_TYPE_DELAY:
			m.Delay = x.GetValue()
		}
	}
	return m
}

// ───────────────────────────── sondaggio di Pola ─────────────────────────────

// topo è la vista del TED usata per risolvere SID e nomi.
type topo struct {
	nodesByName map[string]*Node
	nodeBySID   map[uint32]*Node
	nodeByIP    map[string]*Node  // system IP → nodo
	ipOwner     map[string]string // IP di interfaccia → nodo
}

func newTopo() *topo {
	return &topo{nodesByName: map[string]*Node{}, nodeBySID: map[uint32]*Node{}, nodeByIP: map[string]*Node{}, ipOwner: map[string]string{}}
}

func (b *Bridge) poll(ctx context.Context) {
	ctx, cancel := context.WithTimeout(ctx, 4*time.Second)
	defer cancel()

	snap := Snapshot{TS: time.Now().Format(time.RFC3339), Sessions: []Session{}, Policies: []Policy{}, Nodes: []Node{}, Links: []Link{}}
	ted, tedErr := b.cli.GetTED(ctx, &pb.GetTEDRequest{})
	sess, sessErr := b.cli.GetSessionList(ctx, &pb.GetSessionListRequest{})
	pols, polErr := b.cli.GetSRPolicyList(ctx, &pb.GetSRPolicyListRequest{})
	if sessErr != nil || polErr != nil {
		e := sessErr
		if e == nil {
			e = polErr
		}
		b.mu.Lock()
		wasUp := b.snap.PolaUp || b.first
		b.snap.PolaUp, b.snap.Error, b.snap.TS = false, e.Error(), snap.TS
		b.mu.Unlock()
		if wasUp {
			b.emit("bridge", "error", "Pola non raggiungibile: %v", e)
		}
		b.first = false
		return
	}
	snap.PolaUp = true

	// ── TED: nodi e link, ricordando quelli visti in passato (per disegnare anche i link caduti) ──
	b.mu.Lock()
	for _, n := range b.nodes {
		n.Up = false
	}
	for _, l := range b.links {
		l.Up = false
	}
	if tedErr == nil {
		snap.TEDEnabled = ted.GetEnabled()
		ridName := map[string]string{}
		for _, n := range ted.GetNodes() {
			ridName[n.GetRouterId()] = n.GetHostname()
		}
		for _, n := range ted.GetNodes() {
			name := n.GetHostname()
			if name == "" {
				name = n.GetRouterId()
			}
			nn := b.nodes[name]
			if nn == nil {
				nn = &Node{ID: name}
				b.nodes[name] = nn
			}
			nn.RouterID, nn.Up = n.GetRouterId(), true
			nn.SRGB = []uint32{n.GetSrgbBegin(), n.GetSrgbEnd()}
			for _, p := range n.GetPrefixes() {
				if p.SidIndex != nil && strings.HasSuffix(p.GetPrefix(), "/32") {
					nn.SystemIP = strings.TrimSuffix(p.GetPrefix(), "/32")
					nn.SID = n.GetSrgbBegin() + p.GetSidIndex()
				}
			}
			for _, l := range n.GetLinks() {
				rn, ok := ridName[l.GetRemote().GetRouterId()]
				if !ok {
					continue
				}
				lip, rip := l.GetLocal().GetIpv4(), l.GetRemote().GetIpv4()
				key := linkKey(name, lip, rn, rip)
				lk := b.links[key]
				if lk == nil {
					lk = &Link{ID: key}
					if name+"/"+lip <= rn+"/"+rip { // orientazione stabile: A = lato "minore"
						lk.A, lk.AIP, lk.B, lk.BIP = name, lip, rn, rip
					} else {
						lk.A, lk.AIP, lk.B, lk.BIP = rn, rip, name, lip
					}
					b.links[key] = lk
				}
				lk.Up = true
				var adj uint32
				for _, a := range l.GetAdjSids() {
					adj = a.GetSid()
				}
				if lk.A == name && lk.AIP == lip {
					lk.AB, lk.AdjAB = metricsOf(l), adj
				} else {
					lk.BA, lk.AdjBA = metricsOf(l), adj
				}
			}
		}
	}
	t := newTopo()
	for _, n := range b.nodes {
		snap.Nodes = append(snap.Nodes, *n)
		c := *n
		t.nodesByName[n.ID] = &c
		if n.SID != 0 && n.Up {
			t.nodeBySID[n.SID] = &c
		}
		if n.SystemIP != "" {
			t.nodeByIP[n.SystemIP] = &c
		}
	}
	for _, l := range b.links {
		snap.Links = append(snap.Links, *l)
		t.ipOwner[l.AIP], t.ipOwner[l.BIP] = l.A, l.B
	}
	b.mu.Unlock()
	sort.Slice(snap.Nodes, func(i, j int) bool { return snap.Nodes[i].ID < snap.Nodes[j].ID })
	sort.Slice(snap.Links, func(i, j int) bool { return snap.Links[i].ID < snap.Links[j].ID })

	nodeOfIP := func(ip string) string {
		if n, ok := t.nodeByIP[ip]; ok {
			return n.ID
		}
		return ip
	}

	// ── sessioni ──
	for _, s := range sess.GetSessions() {
		peer := addrStr(s.GetPeerAddr())
		ss := Session{Peer: peer, Node: nodeOfIP(peer), State: sessionStateName(s.GetState()), Sync: syncName(s.GetSyncState()),
			UptimeSec: s.GetUptimeNanos() / 1e9}
		if ss.Node == peer {
			ss.Node = ""
		}
		switch s.GetPccType() {
		case pb.PccType_PCC_TYPE_RFC_COMPLIANT:
			ss.PccType = "rfc"
		case pb.PccType_PCC_TYPE_CISCO_LEGACY:
			ss.PccType = "cisco-legacy"
		case pb.PccType_PCC_TYPE_JUNIPER_LEGACY:
			ss.PccType = "juniper-legacy"
		}
		if et := s.GetEffectiveTimers(); et != nil {
			ss.Keepalive, ss.Dead = et.GetKeepalive(), et.GetDeadTimer()
		}
		snap.Sessions = append(snap.Sessions, ss)
	}
	sort.Slice(snap.Sessions, func(i, j int) bool { return snap.Sessions[i].Peer < snap.Sessions[j].Peer })

	// ── policy ──
	b.reg.mu.Lock()
	managed := map[string]*PolicyRequest{}
	for k, v := range b.reg.Entries {
		managed[k] = v
	}
	b.reg.mu.Unlock()
	for _, ps := range pols.GetSessions() {
		peer := addrStr(ps.GetPeerAddr())
		for _, p := range ps.GetSrPolicies() {
			pv := Policy{Name: p.GetPolicyName(), PlspID: p.GetPlspId(), Peer: peer, State: stateName(p.GetState()),
				HeadendIP: addrStr(p.GetHeadend()), EndpointIP: addrStr(p.GetEndpoint()), Color: p.GetColor(), Type: "reported", Owner: "pcc"}
			pv.Headend, pv.Endpoint = nodeOfIP(pv.HeadendIP), nodeOfIP(pv.EndpointIP)
			if cp := p.GetCandidatePath(); cp != nil {
				pv.Preference = cp.GetPreference()
				if d := cp.GetDynamic(); d != nil {
					pv.Type, pv.Metric, pv.Owner = "dynamic", metricName(d.GetMetric()), "pola"
				} else if cp.GetExplicit() != nil {
					pv.Type, pv.Owner = "explicit", "pola"
				}
			}
			segs := p.GetSegmentList()
			if len(segs) == 0 && p.GetCandidatePath().GetExplicit() != nil {
				segs = p.GetCandidatePath().GetExplicit().GetSegmentList()
			}
			pv.Segments = []Segment{}
			for _, sg := range segs {
				pv.Segments = append(pv.Segments, t.describeSegment(sg))
			}
			if req, ok := managed[pv.Name]; ok && peer == b.peerOf(req, t) {
				pv.Managed, pv.Owner, pv.CreatedAt = true, "bridge", req.CreatedAt
				pv.Waypoints = req.Waypoints
				if pv.Metric == "" {
					pv.Metric = req.Metric
				}
			}
			pv.Hops = t.expand(pv.Headend, pv.Segments, snap.Links)
			snap.Policies = append(snap.Policies, pv)
		}
	}
	sort.Slice(snap.Policies, func(i, j int) bool {
		if snap.Policies[i].Peer != snap.Policies[j].Peer {
			return snap.Policies[i].Peer < snap.Policies[j].Peer
		}
		return snap.Policies[i].PlspID < snap.Policies[j].PlspID
	})

	// ── pubblica, eventi, riconciliazione ──
	sigSnap := snap
	sigSnap.TS = ""
	sig, _ := json.Marshal(sigSnap)
	js, _ := json.Marshal(snap)
	b.mu.Lock()
	changed := string(sig) != b.lastSig
	b.lastSig = string(sig)
	b.snap, b.snapJSON = snap, js
	b.mu.Unlock()
	b.diffEvents(snap)
	if changed {
		b.broadcastState(js)
	}
	b.reconcile(ctx, snap, t)
}

func (b *Bridge) peerOf(req *PolicyRequest, t *topo) string {
	ip, _ := t.resolve(req.Headend)
	return ip
}

// resolve accetta un hostname del TED o un IP e restituisce l'IP di sistema.
func (t *topo) resolve(s string) (string, bool) {
	if n, ok := t.nodesByName[s]; ok && n.SystemIP != "" {
		return n.SystemIP, true
	}
	if _, err := netip.ParseAddr(s); err == nil {
		return s, true
	}
	return "", false
}

func (t *topo) describeSegment(sg *pb.Segment) Segment {
	sid, _ := strconv.ParseUint(sg.GetSid(), 10, 32)
	s := Segment{SID: sg.GetSid(), Kind: "other", Label: sg.GetSid()}
	if n, ok := t.nodeBySID[uint32(sid)]; ok {
		s.Kind, s.Node, s.Label = "node", n.ID, fmt.Sprintf("%s (%s)", n.ID, sg.GetSid())
		return s
	}
	if owner, ok := t.ipOwner[sg.GetLocalAddr()]; ok { // SID di adiacenza: l'IP locale dice a chi appartiene
		to := t.ipOwner[sg.GetRemoteAddr()]
		s.Kind, s.Node, s.Peer = "adj", owner, to
		s.Label = fmt.Sprintf("adj %s→%s (%s)", owner, to, sg.GetSid())
		return s
	}
	if n, ok := t.nodeByIP[sg.GetLocalAddr()]; ok {
		s.Kind, s.Node, s.Label = "node", n.ID, fmt.Sprintf("%s (%s)", n.ID, sg.GetSid())
	}
	return s
}

// ── espansione del percorso: Dijkstra sui link attivi (metrica IGP) fra le tappe della segment list ──

type pqItem struct {
	node string
	dist uint32
}
type pq []pqItem

func (p pq) Len() int            { return len(p) }
func (p pq) Less(i, j int) bool  { return p[i].dist < p[j].dist }
func (p pq) Swap(i, j int)       { p[i], p[j] = p[j], p[i] }
func (p *pq) Push(x interface{}) { *p = append(*p, x.(pqItem)) }
func (p *pq) Pop() interface{} {
	o := *p
	n := len(o)
	x := o[n-1]
	*p = o[:n-1]
	return x
}

func shortest(links []Link, from, to string) []string {
	if from == to {
		return []string{from}
	}
	type edge struct {
		to string
		w  uint32
	}
	adj := map[string][]edge{}
	for _, l := range links {
		if !l.Up {
			continue
		}
		wab, wba := l.AB.IGP, l.BA.IGP
		if wab == 0 {
			wab = 10
		}
		if wba == 0 {
			wba = 10
		}
		adj[l.A] = append(adj[l.A], edge{l.B, wab})
		adj[l.B] = append(adj[l.B], edge{l.A, wba})
	}
	dist := map[string]uint32{from: 0}
	prev := map[string]string{}
	h := &pq{{from, 0}}
	for h.Len() > 0 {
		it := heap.Pop(h).(pqItem)
		if it.dist > dist[it.node] {
			continue
		}
		for _, e := range adj[it.node] {
			nd := it.dist + e.w
			if d, ok := dist[e.to]; !ok || nd < d || (nd == d && it.node < prev[e.to]) {
				dist[e.to], prev[e.to] = nd, it.node
				heap.Push(h, pqItem{e.to, nd})
			}
		}
	}
	if _, ok := dist[to]; !ok {
		return nil
	}
	var rev []string
	for n := to; n != from; n = prev[n] {
		rev = append(rev, n)
	}
	rev = append(rev, from)
	for i, j := 0, len(rev)-1; i < j; i, j = i+1, j-1 {
		rev[i], rev[j] = rev[j], rev[i]
	}
	return rev
}

func (t *topo) expand(headend string, segs []Segment, links []Link) []string {
	if headend == "" || t.nodesByName[headend] == nil {
		return []string{}
	}
	hops := []string{headend}
	cur := headend
	for _, s := range segs {
		if s.Node == "" {
			continue
		}
		if p := shortest(links, cur, s.Node); p != nil {
			hops = append(hops, p[1:]...)
			cur = s.Node
		}
		if s.Kind == "adj" && s.Peer != "" && t.nodesByName[s.Peer] != nil {
			hops = append(hops, s.Peer)
			cur = s.Peer
		}
	}
	return hops
}

// ───────────────────────────── eventi ─────────────────────────────

func segKey(s []Segment) string {
	var k []string
	for _, x := range s {
		k = append(k, x.SID)
	}
	return strings.Join(k, ",")
}

func (b *Bridge) diffEvents(s Snapshot) {
	curS := map[string]Session{}
	for _, x := range s.Sessions {
		curS[x.Peer] = x
	}
	curP := map[string]Policy{}
	for _, p := range s.Policies {
		curP[p.Peer+"|"+p.Name] = p
	}
	label := func(x Session) string {
		if x.Node != "" {
			return x.Node
		}
		return x.Peer
	}
	if b.first {
		b.prevSess, b.prevPol, b.first = curS, curP, false
		for _, l := range s.Links {
			b.linkUp[l.ID] = l.Up
		}
		for _, n := range s.Nodes {
			b.nodeUp[n.ID] = n.Up
		}
		b.emit("bridge", "info", "Bridge collegato a Pola: %d sessioni PCEP, %d LSP, %d nodi nel TED", len(s.Sessions), len(s.Policies), len(s.Nodes))
		return
	}
	for peer, x := range curS {
		o, ok := b.prevSess[peer]
		switch {
		case !ok:
			b.emit("session", "info", "Sessione PCEP con %s: %s", label(x), x.State)
		case o.State != x.State:
			lv := "warn"
			if x.State == "up" {
				lv = "info"
			}
			b.emit("session", lv, "Sessione PCEP con %s: %s → %s", label(x), o.State, x.State)
		}
	}
	for peer, o := range b.prevSess {
		if _, ok := curS[peer]; !ok {
			b.emit("session", "warn", "Sessione PCEP con %s rimossa", label(o))
		}
	}
	for k, p := range curP {
		o, ok := b.prevPol[k]
		switch {
		case !ok:
			b.emit("lsp", "info", "LSP %s (%s → %s) %s: %s", p.Name, p.Headend, p.Endpoint, p.State, strings.Join(p.Hops, " → "))
		case o.State != p.State:
			lv := "info"
			if p.State == "down" {
				lv = "warn"
			}
			b.emit("lsp", lv, "LSP %s: %s → %s", p.Name, o.State, p.State)
		case segKey(o.Segments) != segKey(p.Segments):
			b.emit("lsp", "info", "LSP %s cambia percorso: %s → %s", p.Name, strings.Join(o.Hops, " → "), strings.Join(p.Hops, " → "))
		}
	}
	for k, o := range b.prevPol {
		if _, ok := curP[k]; !ok {
			b.emit("lsp", "warn", "LSP %s (%s → %s) rimossa", o.Name, o.Headend, o.Endpoint)
		}
	}
	b.prevSess, b.prevPol = curS, curP

	for _, l := range s.Links {
		was, known := b.linkUp[l.ID]
		switch {
		case !known:
			b.emit("link", "info", "Nuovo link nel TED: %s ↔ %s", l.A, l.B)
		case was && !l.Up:
			b.emit("link", "warn", "Link %s ↔ %s sparito dal TED", l.A, l.B)
		case !was && l.Up:
			b.emit("link", "info", "Link %s ↔ %s di nuovo nel TED", l.A, l.B)
		}
		b.linkUp[l.ID] = l.Up
	}
	for _, n := range s.Nodes {
		if was, ok := b.nodeUp[n.ID]; ok && was != n.Up {
			if n.Up {
				b.emit("node", "info", "Nodo %s di nuovo nel TED", n.ID)
			} else {
				b.emit("node", "warn", "Nodo %s sparito dal TED", n.ID)
			}
		}
		b.nodeUp[n.ID] = n.Up
	}
}

// ───────────────────────────── creazione / cancellazione ─────────────────────────────

type apiError struct {
	Code int
	Msg  string
}

func (e *apiError) Error() string { return e.Msg }

func bad(code int, f string, a ...any) *apiError { return &apiError{code, fmt.Sprintf(f, a...)} }

func (b *Bridge) currentTopo() *topo {
	b.mu.RLock()
	defer b.mu.RUnlock()
	t := newTopo()
	for _, n := range b.nodes {
		c := *n
		t.nodesByName[n.ID] = &c
		if n.SystemIP != "" {
			t.nodeByIP[n.SystemIP] = &c
		}
		if n.SID != 0 {
			t.nodeBySID[n.SID] = &c
		}
	}
	return t
}

func (b *Bridge) buildPB(req *PolicyRequest, t *topo) (*pb.SRPolicy, *apiError) {
	hip, ok := t.resolve(req.Headend)
	if !ok {
		return nil, bad(400, "headend %q sconosciuto", req.Headend)
	}
	eip, ok := t.resolve(req.Endpoint)
	if !ok {
		return nil, bad(400, "endpoint %q sconosciuto", req.Endpoint)
	}
	hb, _ := ip4(hip)
	eb, _ := ip4(eip)
	sr := &pb.SRPolicy{PeerAddr: hb, Headend: hb, Endpoint: eb, Color: req.Color, PolicyName: req.Name}
	pref := req.Preference
	if pref == 0 {
		pref = 100
	}
	if len(req.Segments) > 0 {
		var list []*pb.Segment
		for _, s := range req.Segments {
			sid, err := strconv.ParseUint(s, 10, 32)
			if err != nil {
				return nil, bad(400, "SID %q non valido", s)
			}
			n, ok := t.nodeBySID[uint32(sid)]
			if !ok {
				return nil, bad(400, "SID %s non corrisponde a nessun nodo del TED", s)
			}
			list = append(list, &pb.Segment{Sid: s, LocalAddr: n.SystemIP})
		}
		sr.CandidatePath = &pb.CandidatePath{Preference: pref, Path: &pb.CandidatePath_Explicit{Explicit: &pb.ExplicitPath{SegmentList: list}}}
		return sr, nil
	}
	m, ok := metricType(req.Metric)
	if !ok {
		return nil, bad(400, "metrica %q non valida (igp, te, delay, hopcount) e nessuna segment list", req.Metric)
	}
	d := &pb.DynamicPath{Metric: m}
	for _, w := range req.Waypoints {
		n, ok := t.nodesByName[w]
		if !ok {
			n, ok = t.nodeByIP[w]
		}
		if !ok {
			return nil, bad(400, "waypoint %q sconosciuto", w)
		}
		d.Waypoints = append(d.Waypoints, &pb.Waypoint{RouterId: n.RouterID})
	}
	sr.CandidatePath = &pb.CandidatePath{Preference: pref, Path: &pb.CandidatePath_Dynamic{Dynamic: d}}
	return sr, nil
}

func (b *Bridge) createPolicy(ctx context.Context, req PolicyRequest) (*PolicyRequest, *apiError) {
	if !nameRe.MatchString(req.Name) {
		return nil, bad(400, "nome non valido: usa lettere, cifre, . _ - (max 40)")
	}
	snap := b.snapshot()
	if !snap.PolaUp {
		return nil, bad(503, "Pola non raggiungibile")
	}
	t := b.currentTopo()
	hip, ok := t.resolve(req.Headend)
	if !ok {
		return nil, bad(400, "headend %q sconosciuto", req.Headend)
	}
	if len(req.Segments) > 0 && req.Metric != "" {
		return nil, bad(400, "specifica o una metrica (dinamica) o una segment list (esplicita), non entrambe")
	}
	if !snap.TEDEnabled {
		return nil, bad(409, "TED non disponibile (BGP-LS non attivo)")
	}
	up := false
	for _, s := range snap.Sessions {
		if s.Peer == hip && s.State == "up" && s.Sync == "finished" {
			up = true
		}
	}
	if !up {
		return nil, bad(409, "nessuna sessione PCEP attiva e sincronizzata con %s", req.Headend)
	}
	b.reg.mu.Lock()
	defer b.reg.mu.Unlock()
	if _, exists := b.reg.Entries[req.Name]; exists {
		return nil, bad(409, "esiste già una policy gestita con nome %q", req.Name)
	}
	for _, p := range snap.Policies {
		if p.Name == req.Name && p.Peer == hip {
			return nil, bad(409, "il router %s ha già una LSP di nome %q (non gestita dal bridge)", req.Headend, req.Name)
		}
	}
	if req.Color == 0 {
		used := map[uint32]bool{}
		for _, e := range b.reg.Entries {
			used[e.Color] = true
		}
		for c := uint32(1000); ; c++ {
			if !used[c] {
				req.Color = c
				break
			}
		}
	}
	sr, aerr := b.buildPB(&req, t)
	if aerr != nil {
		return nil, aerr
	}
	if _, err := b.cli.CreateSRPolicy(ctx, &pb.CreateSRPolicyRequest{SrPolicy: sr, Asn: asn}); err != nil {
		return nil, bad(502, "Pola ha rifiutato la policy: %v", err)
	}
	req.CreatedAt = time.Now().Format(time.RFC3339)
	b.reg.Entries[req.Name] = &req
	b.reg.lastOp[req.Name] = time.Now()
	b.reg.saveLocked()
	kind := "esplicita"
	if len(req.Segments) == 0 {
		kind = "dinamica " + strings.ToLower(req.Metric)
	}
	b.emit("api", "info", "Creata policy %s (%s): %s → %s", req.Name, kind, req.Headend, req.Endpoint)
	return &req, nil
}

func (b *Bridge) deletePolicy(ctx context.Context, name string) *apiError {
	b.reg.mu.Lock()
	req, ok := b.reg.Entries[name]
	b.reg.mu.Unlock()
	if !ok {
		return bad(403, "la LSP %q non è gestita dal PCE: non viene toccata", name)
	}
	t := b.currentTopo()
	peer := b.peerOf(req, t)
	var plsp uint32
	for _, p := range b.snapshot().Policies {
		if p.Name == name && p.Peer == peer {
			plsp = p.PlspID
		}
	}
	if plsp != 0 {
		pbPeer, _ := ip4(peer)
		if _, err := b.cli.DeleteSRPolicy(ctx, &pb.DeleteSRPolicyRequest{SrPolicy: &pb.SRPolicy{PeerAddr: pbPeer, PlspId: plsp}}); err != nil {
			return bad(502, "Pola non riesce a cancellare la policy: %v", err)
		}
	}
	b.reg.mu.Lock()
	delete(b.reg.Entries, name)
	b.reg.lastOp[name] = time.Now()
	b.reg.saveLocked()
	b.reg.mu.Unlock()
	b.emit("api", "info", "Cancellata policy %s", name)
	return nil
}

// ───────────────────────────── riconciliazione ─────────────────────────────

// reconcile riapplica le policy del registro che Pola ha perso (riavvio di polad) e ripulisce quelle
// che il router ha ri-riportato senza le informazioni di calcolo (tipo "reported" al posto di "dynamic").
func (b *Bridge) reconcile(ctx context.Context, s Snapshot, t *topo) {
	b.reg.mu.Lock()
	entries := make([]*PolicyRequest, 0, len(b.reg.Entries))
	for _, e := range b.reg.Entries {
		entries = append(entries, e)
	}
	b.reg.mu.Unlock()
	for _, e := range entries {
		b.reg.mu.Lock()
		last := b.reg.lastOp[e.Name]
		b.reg.mu.Unlock()
		if time.Since(last) < reapplyGrace {
			continue
		}
		peer := b.peerOf(e, t)
		sessionOK := false
		for _, x := range s.Sessions {
			if x.Peer == peer && x.State == "up" && x.Sync == "finished" {
				sessionOK = true
			}
		}
		if !sessionOK || !s.TEDEnabled || len(t.nodesByName) == 0 {
			continue
		}
		var found *Policy
		for i := range s.Policies {
			if s.Policies[i].Name == e.Name && s.Policies[i].Peer == peer {
				found = &s.Policies[i]
			}
		}
		wantDyn := len(e.Segments) == 0
		switch {
		case found == nil:
			sr, aerr := b.buildPB(e, t)
			if aerr != nil {
				continue
			}
			if _, err := b.cli.CreateSRPolicy(ctx, &pb.CreateSRPolicyRequest{SrPolicy: sr, Asn: asn}); err != nil {
				b.emit("reapply", "error", "Riapplicazione di %s fallita: %v", e.Name, err)
			} else {
				b.emit("reapply", "info", "Policy %s riapplicata (era assente da Pola)", e.Name)
			}
			b.reg.mu.Lock()
			b.reg.lastOp[e.Name] = time.Now()
			b.reg.mu.Unlock()
		case wantDyn && found.Type != "dynamic":
			// Pola è ripartito: il router ha ri-riportato l'LSP (SR OS non la lascia cancellare, PCErr 19/3), ma Pola
			// non sa più che è dinamica. Ricreare con lo stesso nome la fa "adottare" a Pola (patch 0004).
			sr, aerr := b.buildPB(e, t)
			if aerr != nil {
				continue
			}
			if _, err := b.cli.CreateSRPolicy(ctx, &pb.CreateSRPolicyRequest{SrPolicy: sr, Asn: asn}); err != nil {
				b.emit("reapply", "error", "Riadozione di %s fallita: %v", e.Name, err)
			} else {
				b.emit("reapply", "info", "LSP %s ri-riportata dal router dopo il riavvio di Pola: riadottata come dinamica (%s)", e.Name, e.Metric)
			}
			b.reg.mu.Lock()
			b.reg.lastOp[e.Name] = time.Now()
			b.reg.mu.Unlock()
		}
	}
}

// ───────────────────────────── HTTP ─────────────────────────────

func writeJSON(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Access-Control-Allow-Origin", "*")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(v)
}

func writeErr(w http.ResponseWriter, e *apiError) {
	writeJSON(w, e.Code, map[string]string{"error": e.Msg})
}

func (b *Bridge) snapshot() Snapshot {
	b.mu.RLock()
	defer b.mu.RUnlock()
	return b.snap
}

func (b *Bridge) routes() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /api/pce/health", func(w http.ResponseWriter, r *http.Request) {
		s := b.snapshot()
		writeJSON(w, 200, map[string]any{"ok": true, "pola_up": s.PolaUp, "ted_enabled": s.TEDEnabled, "ts": s.TS})
	})
	mux.HandleFunc("GET /api/pce/state", func(w http.ResponseWriter, r *http.Request) { writeJSON(w, 200, b.snapshot()) })
	mux.HandleFunc("GET /api/pce/sessions", func(w http.ResponseWriter, r *http.Request) { writeJSON(w, 200, b.snapshot().Sessions) })
	mux.HandleFunc("GET /api/pce/policies", func(w http.ResponseWriter, r *http.Request) { writeJSON(w, 200, b.snapshot().Policies) })
	mux.HandleFunc("GET /api/pce/topology", func(w http.ResponseWriter, r *http.Request) {
		s := b.snapshot()
		writeJSON(w, 200, map[string]any{"ted_enabled": s.TEDEnabled, "nodes": s.Nodes, "links": s.Links})
	})
	mux.HandleFunc("POST /api/pce/policies", func(w http.ResponseWriter, r *http.Request) {
		var req PolicyRequest
		dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 64<<10))
		dec.DisallowUnknownFields()
		if err := dec.Decode(&req); err != nil {
			writeErr(w, bad(400, "JSON non valido: %v", err))
			return
		}
		out, aerr := b.createPolicy(r.Context(), req)
		if aerr != nil {
			writeErr(w, aerr)
			return
		}
		writeJSON(w, 201, out)
	})
	mux.HandleFunc("DELETE /api/pce/policies/{name}", func(w http.ResponseWriter, r *http.Request) {
		if aerr := b.deletePolicy(r.Context(), r.PathValue("name")); aerr != nil {
			writeErr(w, aerr)
			return
		}
		writeJSON(w, 200, map[string]bool{"ok": true})
	})
	mux.HandleFunc("GET /api/pce/events", func(w http.ResponseWriter, r *http.Request) {
		fl, ok := w.(http.Flusher)
		if !ok {
			writeErr(w, bad(500, "streaming non supportato"))
			return
		}
		w.Header().Set("Content-Type", "text/event-stream")
		w.Header().Set("Cache-Control", "no-cache")
		w.Header().Set("Connection", "keep-alive")
		w.Header().Set("Access-Control-Allow-Origin", "*")
		w.Header().Set("X-Accel-Buffering", "no")
		ch := make(chan []byte, 64)
		b.evMu.Lock()
		hist := append([]Event(nil), b.events...)
		b.clients[ch] = struct{}{}
		b.evMu.Unlock()
		defer func() { b.evMu.Lock(); delete(b.clients, ch); b.evMu.Unlock() }()
		b.mu.RLock()
		js := b.snapJSON
		b.mu.RUnlock()
		if js != nil {
			fmt.Fprintf(w, "event: state\ndata: %s\n\n", js)
		}
		for _, e := range hist {
			d, _ := json.Marshal(e)
			fmt.Fprintf(w, "event: pce\ndata: %s\n\n", d)
		}
		fl.Flush()
		hb := time.NewTicker(20 * time.Second)
		defer hb.Stop()
		for {
			select {
			case <-r.Context().Done():
				return
			case m := <-ch:
				w.Write(m)
				fl.Flush()
			case <-hb.C:
				fmt.Fprint(w, ": heartbeat\n\n")
				fl.Flush()
			}
		}
	})
	return mux
}

func main() {
	conn, err := grpc.NewClient(polaAddr, grpc.WithTransportCredentials(insecure.NewCredentials()))
	if err != nil {
		log.Fatalf("gRPC: %v", err)
	}
	b := &Bridge{
		cli: pb.NewPCEServiceClient(conn), reg: newRegistry(registryPath),
		nodes: map[string]*Node{}, links: map[string]*Link{}, clients: map[chan []byte]struct{}{}, first: true,
		linkUp: map[string]bool{}, nodeUp: map[string]bool{},
	}
	go func() {
		tk := time.NewTicker(pollEvery)
		for {
			b.poll(context.Background())
			<-tk.C
		}
	}()
	log.Printf("pce-bridge: Pola %s, HTTP %s, registro %s (%d policy)", polaAddr, listenAddr, registryPath, len(b.reg.Entries))
	if err := http.ListenAndServe(listenAddr, b.routes()); err != nil && !errors.Is(err, http.ErrServerClosed) {
		log.Fatal(err)
	}
}
