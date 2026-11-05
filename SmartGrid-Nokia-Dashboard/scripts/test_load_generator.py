#!/usr/bin/env python3
"""Unit tests of the background-load generator in tpt-daemon.py (loopback only: touches no lab, no router).
Run: python3 scripts/test_load_generator.py      (takes ~60 s: it checks real pacing and timeouts)"""
import importlib.util, os, time, sys, threading
spec = importlib.util.spec_from_file_location('tpt', os.path.join(os.path.dirname(os.path.abspath(__file__)), 'tpt-daemon.py'))
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
ok = True
def check(name, cond, info=''):
    global ok; ok &= bool(cond); print(('✔' if cond else '✘'), name, info)

g = m.LoadGenerator('127.0.0.1', '127.0.0.1'); g.start_rx()
# 1) ritmo e consegna
g.start(pps=800, size=1472); time.sleep(8); s = g.status()
check('ritmo: 800 pkt/s entro ±3%', abs(s['tx']['pps']-800) <= 24, f"tx={s['tx']['pps']}")
check('carico utile ~9,42 Mbit/s', abs(s['tx']['mbps']-9.42) < 0.35, f"tx={s['tx']['mbps']} wire={s['tx']['wire_mbps']}")
check('nessuna perdita su loopback', s['rx']['lost'] == 0 and s['rx']['loss_pct'] == 0.0, f"rx={s['rx']['pkts']} lost={s['rx']['lost']}")
check('ritardo e jitter misurati', s['rx']['delay_ms'] is not None and s['rx']['delay_ms'] < 5, f"delay={s['rx']['delay_ms']} jitter={s['rx']['jitter_ms']}")
g.stop('prova'); check('stop: non più in esecuzione, motivo registrato', not g.is_running and g.status()['stop_reason'] == 'prova')
# 2) limite di sicurezza
pps, size, cl = g.configure(mbps=20); check('clamp: 20 Mbit/s -> 900 pkt/s', pps == 900 and size == 1472 and cl and cl['requested_pps'] > 1600, f"pps={pps} clamped={cl}")
check('mbps -> pps: 1 Mbit/s a 1000 B = 125 pkt/s', g.configure(mbps=1, size=1000)[0] == 125.0)
check('dimensione limitata: 9000 B -> 1472, 1 B -> 20', g.configure(pps=10, size=9000)[1] == 1472 and g.configure(pps=10, size=1)[1] == m.LOAD_MIN_SIZE)
try: g.start(); check('senza ritmo -> errore', False)
except ValueError: check('senza ritmo -> errore', True)
# 3) durata
g.start(pps=200, seconds=2); time.sleep(4.2); check('seconds=2: si ferma da solo', not g.is_running and g.status()['stop_reason'] == 'time elapsed', g.status()['stop_reason'])
# 4) guardia GOOSE
alive = {'v': True}; g2 = m.LoadGenerator('127.0.0.1', '127.0.0.1', goose_alive=lambda: alive['v'], max_pps=900)
g2.start(pps=100); time.sleep(1.5); check('GOOSE ok: continua', g2.is_running)
alive['v'] = False; time.sleep(2.5); check('GOOSE perso: si ferma e lo dice', not g2.is_running and g2.status()['stop_reason'] == 'peer GOOSE lost', g2.status()['stop_reason'])
# 4b) ripresa automatica dopo la guardia, stop esplicito definitivo, limite di riprese
st = {'alive': True, 'fresh': True}
m.LOAD_RESUME_S = 2.0
g3 = m.LoadGenerator('127.0.0.1', '127.0.0.1', goose_alive=lambda: st['alive'], goose_fresh=lambda: st['fresh'])
g3.start_rx(); g3.start(pps=100); time.sleep(1.5)
st['alive'] = st['fresh'] = False; time.sleep(2.6)
check('guardia: in pausa (non fermo per sempre)', (not g3.is_running) and g3.status()['paused'] and g3.status()['stop_reason'] == 'peer GOOSE lost')
st['alive'] = st['fresh'] = True; time.sleep(1.2); check('GOOSE tornato ma non ancora stabile: non riparte', not g3.is_running)
time.sleep(3.0); check('dopo 2 s di GOOSE regolare: riparte da solo allo stesso ritmo', g3.is_running and g3.status()['target']['pps'] == 100.0 and not g3.status()['paused'])
st['alive'] = st['fresh'] = False; time.sleep(2.6); g3.stop('esplicito'); st['alive'] = st['fresh'] = True; time.sleep(4.5)
check('stop esplicito durante la pausa: non riparte', not g3.is_running and not g3.status()['paused'])
m.LOAD_RESUME_MAX = 1; g3.start(pps=100); time.sleep(1.2)
for i in range(2):
    st['alive'] = st['fresh'] = False; time.sleep(2.6); st['alive'] = st['fresh'] = True; time.sleep(4.0)
check('limite di riprese: dopo la prima non riparte più e lo dice', (not g3.is_running) and 'repeatedly' in (g3.status()['stop_reason'] or ''), g3.status()['stop_reason'])
g3.stop()
# 5) sequenza che riparte da zero non crea perdite negative
before = g.status()['rx']['lost']; g.start(pps=100); time.sleep(1.5); g.stop(); check('riavvio del mittente: nessuna perdita spuria', g.status()['rx']['lost'] == before, f"{before}->{g.status()['rx']['lost']}")
# 6) ritocco di un carico attivo
g.start(pps=100); time.sleep(1.2); g.start(pps=300); time.sleep(1.0); n0 = g.tx_pkts; time.sleep(3.0); t = (g.tx_pkts - n0) / 3.0; g.stop(); check('ritocco al volo 100 -> 300 pkt/s (pacchetti inviati/s)', 285 <= t <= 315, f"tx={t:.1f}")
# 7) conteggi complessivi
s = g.status(); check('contatori coerenti', s['tx']['pkts'] >= s['rx']['pkts'] > 0, f"tx={s['tx']['pkts']} rx={s['rx']['pkts']}")
print('\nESITO:', 'tutto ok' if ok else 'ERRORI'); sys.exit(0 if ok else 1)
