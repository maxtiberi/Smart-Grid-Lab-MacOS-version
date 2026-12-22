#!/usr/bin/env python3
"""Ponte tra rtu.py e lo sketch della UNO Q: LED di stato (Modulino Pixels) e OLED.

rtu.py scrive lo stato in /run/rtu/stato.json; questo script lo legge ogni
0,5 s e lo passa allo sketch firmware/rtu_unoq_stato con una chiamata Bridge:

    stato_rtu("RTU A|10.50.1.10|1|1234|1,I,2,C|3,S,0,?")

    nome | ip | scada (1 collegato, 0 silente) | cicli | un blocco per IED:
    id , tipo (I interruttore, S sezionatore, M misure) ,
         comunicazione (2 OK, 1 degradata, 0 persa) ,
         apparato (C chiuso, A aperto, T scattato, ? ignoto)

Una stringa sola perche' il Bridge passa bene stringhe corte (sotto i 256 byte)
e lo sketch non deve cambiare se cambiano gli IED.

Uso:
    sudo python3 ponte_led.py --config /opt/rtu/rtu.json
    python3 ponte_led.py --config rtu-a.json --stato stato.json --prova   # stampa e basta
"""

import argparse
import json
import sys
import time

TIPI = {"interruttore": "I", "sezionatore": "S", "misure": "M"}
COMM = {"OK": 2, "DEGRADATA": 1, "PERSA": 0}
TIPO_PREDEFINITO = {1: "I", 4: "I", 3: "S", 2: "M"}   # finche' l'IED non risponde
KEEPALIVE_S = 2.0          # anche senza cambi, lo sketch riceve un segno di vita


def scada_tcp(porte, tabella="/proc/net/tcp"):
    """True se c'e' una connessione TCP stabilita su una delle porte locali
    (es. 2404: lo SCADA IEC 104 del lab collegato a rtu_responder.py)
    che non sta ritrasmettendo."""
    try:
        with open(tabella) as f:
            righe = f.read().splitlines()[1:]
    except OSError:
        return False
    for r in righe:
        c = r.split()
        # stabilita (01) e senza ritrasmissioni in corso: se la rete si interrompe
        # la RTU continua a spedire misure, il kernel ritrasmette e il LED va rosso
        # entro pochi secondi, senza aspettare i minuti del timeout TCP
        if (len(c) > 6 and c[3] == "01" and int(c[1].split(":")[1], 16) in porte
                and int(c[6], 16) == 0):
            return True
    return False


def leggi(percorso):
    try:
        with open(percorso) as f:
            return json.load(f)
    except (OSError, ValueError):
        return None


def apparato(x) -> str:
    if x.get("comunicazione") == "PERSA":
        return "?"
    if x.get("scatto"):
        return "T"
    return "C" if x.get("chiuso") else "A"


def componi(cfg: dict, stato, iec104: bool = False) -> str:
    nome = cfg.get("nome", "RTU")
    ip = cfg.get("rete", "").split("·")[-1].strip() or "-"
    if stato is None:
        # rtu.py fermo: gli IED della configurazione, tutti ignoti
        blocchi = [f"{i},{TIPO_PREDEFINITO.get(i, '?')},0,?" for i in cfg.get("ied", [])]
        return "|".join([nome, ip, "1" if iec104 else "0", "0"] + blocchi)
    blocchi = [f"{x['id']},{TIPI.get(x.get('tipo')) or TIPO_PREDEFINITO.get(x['id'], '?')},{COMM.get(x.get('comunicazione'), 0)},{apparato(x)}"
               for x in stato.get("ied", [])]
    return "|".join([nome, ip, "1" if (stato.get("scada") or iec104) else "0",
                     str(stato.get("cicli", 0))] + blocchi)


def main():
    ap = argparse.ArgumentParser(description="Stato di rtu.py verso LED e OLED della UNO Q")
    ap.add_argument("--config", required=True, help="stesso file di rtu.py")
    ap.add_argument("--stato", help="file di stato (default: file_stato della config)")
    ap.add_argument("--prova", action="store_true", help="stampa il messaggio senza Bridge")
    ap.add_argument("--socket", default=None, help="socket di arduino-router")
    a = ap.parse_args()
    cfg = json.load(open(a.config))
    percorso = a.stato or cfg.get("file_stato", "/run/rtu/stato.json")

    porte_iec = set(cfg.get("porte_scada_tcp", [2404]))   # SCADA IEC 104 del lab
    if a.prova:
        print(componi(cfg, leggi(percorso), scada_tcp(porte_iec)))
        return

    from bridge_router import SOCKET_ROUTER, BridgeRouter, ErroreBridge
    bridge = BridgeRouter.crea(a.socket or SOCKET_ROUTER, timeout_s=5.0)
    print(f"ponte LED: {percorso} -> sketch (stato_rtu)", flush=True)
    ultimo, inviato, errore_prec = None, 0.0, None
    while True:
        msg = componi(cfg, leggi(percorso), scada_tcp(porte_iec))
        adesso = time.monotonic()
        if msg != ultimo or adesso - inviato >= KEEPALIVE_S:
            try:
                bridge.chiama("stato_rtu", msg)
                if errore_prec:
                    print("sketch di nuovo raggiungibile", flush=True)
                ultimo, inviato, errore_prec = msg, adesso, None
            except (ErroreBridge, OSError) as e:
                if str(e) != errore_prec:
                    print(f"sketch non raggiungibile: {e}", file=sys.stderr, flush=True)
                    errore_prec = str(e)
                time.sleep(2)
        time.sleep(0.5)


if __name__ == "__main__":
    main()
