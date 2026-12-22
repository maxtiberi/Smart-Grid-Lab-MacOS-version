#!/usr/bin/env python3
"""Display e-ink della RTU: pagine di stato, schema unifilare e immagini.

Gira sul lato Linux della UNO Q come servizio separato da rtu.py:
  - legge lo stato che rtu.py scrive in "file_stato" (/run/rtu/stato.json)
  - disegna la pagina con Pillow (400 x 300, bianco e nero)
  - manda solo i pezzi d'immagine cambiati allo sketch del microcontrollore
    (firmware/rtu_unoq_display), che pilota il display con GxEPD2

Il display e' un Waveshare 4,2" e-Paper Module V2 (SSD1683, 400 x 300).
Se rtu.py si ferma, il display mostra la scritta "DATI FERMI": un e-ink
conserva l'ultima immagine anche senza alimentazione, quindi senza l'avviso
sembrerebbe tutto normale.

Uso:
    python3 display_eink.py --config /opt/rtu/rtu.json                 # servizio
    python3 display_eink.py --config rtu-a.json --anteprima prova.png  # senza hardware
    python3 display_eink.py --config rtu-a.json --anteprima prova.png --stato stato.json --pagina schema

Dipendenze: python3-pil (sudo apt install python3-pil fonts-dejavu-core).
"""

import argparse
import json
import os
import sys
import time

from PIL import Image, ImageDraw, ImageFont, ImageOps

LARGHEZZA, ALTEZZA = 400, 300
BYTE_FRAME = LARGHEZZA * ALTEZZA // 8
BLOCCO = 128                       # byte per chiamata: resta sotto i 256 byte del Bridge
DATI_FERMI_S = 10.0                # stato.json piu' vecchio di cosi': rtu.py e' fermo

NERO, BIANCO = 0, 1

CARTELLA_FONT = "/usr/share/fonts/truetype/dejavu/"


def font(dimensione: int, grassetto: bool = False):
    nome = "DejaVuSans-Bold.ttf" if grassetto else "DejaVuSans.ttf"
    try:
        return ImageFont.truetype(os.path.join(CARTELLA_FONT, nome), dimensione)
    except OSError:
        return ImageFont.load_default(size=dimensione)


F_TITOLO, F_GRANDE, F_NORMALE, F_PICCOLO = font(18, True), font(22, True), font(15), font(12)


# --------------------------------------------------------------- dati
def leggi_stato(percorso: str):
    """Ritorna (stato, eta_s). Stato None se il file non c'e' o non si legge."""
    try:
        with open(percorso) as f:
            stato = json.load(f)
        return stato, time.time() - os.path.getmtime(percorso)
    except (OSError, ValueError):
        return None, None


def stato_apparato(x: dict) -> str:
    if x.get("comunicazione") == "PERSA":
        return "IGNOTO"
    if x.get("tipo") == "misure":
        return "IN MISURA"
    if x.get("scatto"):
        return "SCATTATO"
    return "CHIUSO" if x.get("chiuso") else "APERTO"


def in_allarme(stato) -> bool:
    if not stato:
        return True
    return any(x.get("scatto") or x.get("comunicazione") != "OK" for x in stato.get("ied", []))


# --------------------------------------------------------------- disegno
def nuova_pagina():
    img = Image.new("1", (LARGHEZZA, ALTEZZA), BIANCO)
    return img, ImageDraw.Draw(img)


def testata(d, cfg, titolo_pagina: str):
    d.rectangle([0, 0, LARGHEZZA - 1, 30], fill=NERO)
    d.text((8, 5), cfg.get("nome", "RTU"), font=F_TITOLO, fill=BIANCO)
    rete = cfg.get("rete", "")
    if rete:
        d.text((8 + d.textlength(cfg.get("nome", "RTU") + "  ", font=F_TITOLO), 9), rete,
               font=F_PICCOLO, fill=BIANCO)
    d.text((LARGHEZZA - 8, 9), titolo_pagina, font=F_PICCOLO, fill=BIANCO, anchor="ra")


def piede(d, stato, eta_s):
    y = ALTEZZA - 24
    d.line([0, y, LARGHEZZA, y], fill=NERO)
    if stato is None or eta_s is None or eta_s > DATI_FERMI_S:
        d.rectangle([0, y + 1, LARGHEZZA - 1, ALTEZZA - 1], fill=NERO)
        d.text((8, y + 5), "DATI FERMI: rtu.py non aggiorna lo stato", font=F_PICCOLO, fill=BIANCO)
        d.text((LARGHEZZA - 8, y + 5), time.strftime("%H:%M"), font=F_PICCOLO, fill=BIANCO, anchor="ra")
        return
    scada = "SCADA collegato" if stato.get("scada") else "SCADA silente"
    d.text((8, y + 5), f"{scada}   rifiutati {stato.get('comandi_rifiutati', 0)}",
           font=F_PICCOLO, fill=NERO)
    d.text((LARGHEZZA - 8, y + 5), "agg. " + time.strftime("%H:%M"), font=F_PICCOLO, fill=NERO, anchor="ra")


def simbolo(d, tipo: str, stato_app: str, cx: int, cy: int, s: int = 18):
    """Simbolo unifilare: quadrato (interruttore), lama (sezionatore), cerchio (misure)."""
    if tipo == "interruttore":
        pieno = stato_app == "CHIUSO"
        d.rectangle([cx - s, cy - s, cx + s, cy + s], outline=NERO, width=3, fill=NERO if pieno else BIANCO)
        if stato_app == "SCATTATO":
            d.line([cx - s + 5, cy - s + 5, cx + s - 5, cy + s - 5], fill=NERO, width=3)
            d.line([cx - s + 5, cy + s - 5, cx + s - 5, cy - s + 5], fill=NERO, width=3)
    elif tipo == "sezionatore":
        d.line([cx, cy - s - 4, cx, cy - s], fill=NERO, width=3)
        d.line([cx, cy + s, cx, cy + s + 4], fill=NERO, width=3)
        d.ellipse([cx - 4, cy + s - 4, cx + 4, cy + s + 4], fill=NERO)
        if stato_app == "CHIUSO":
            d.line([cx, cy + s, cx, cy - s], fill=NERO, width=4)
        else:
            d.line([cx, cy + s, cx + s, cy - s + 4], fill=NERO, width=4)
        d.line([cx - 8, cy - s, cx + 8, cy - s], fill=NERO, width=3)
    else:
        d.ellipse([cx - s, cy - s, cx + s, cy + s], outline=NERO, width=3)
        d.text((cx, cy), "V", font=F_NORMALE, fill=NERO, anchor="mm")
    if stato_app == "IGNOTO":
        d.rectangle([cx - 11, cy - 14, cx + 11, cy + 14], fill=BIANCO, outline=NERO)
        d.text((cx, cy), "?", font=F_GRANDE, fill=NERO, anchor="mm")


def pagina_stato(cfg, stato, eta_s):
    img, d = nuova_pagina()
    testata(d, cfg, "STATO")
    ied = (stato or {}).get("ied", [])
    if not ied:
        d.text((LARGHEZZA // 2, ALTEZZA // 2), "In attesa di rtu.py", font=F_GRANDE, fill=NERO, anchor="mm")
    h = (ALTEZZA - 30 - 24) // max(1, len(ied))
    h = min(h, 82)
    for k, x in enumerate(ied):
        y0 = 30 + k * h
        st = stato_apparato(x)
        cy = y0 + h // 2
        simbolo(d, x.get("tipo"), st, 34, cy)
        d.text((66, y0 + 8), f"IED {x['id']}  {x.get('tipo', '?')}", font=F_NORMALE, fill=NERO)
        # stato in grande, in negativo se anomalo
        anomalo = st in ("SCATTATO", "IGNOTO")
        bx = d.textbbox((66, y0 + 28), st, font=F_GRANDE)
        if anomalo:
            d.rectangle([bx[0] - 4, bx[1] - 3, bx[2] + 4, bx[3] + 3], fill=NERO)
        d.text((66, y0 + 28), st, font=F_GRANDE, fill=BIANCO if anomalo else NERO)
        # colonna destra: comunicazione e misure
        comm = x.get("comunicazione", "?")
        d.text((LARGHEZZA - 10, y0 + 8), f"comm {comm}", font=F_NORMALE, fill=NERO, anchor="ra")
        mis = {"interruttore": f"I {x.get('misura_a', 0)}",
               "misure": f"A {x.get('misura_a', 0)}   B {x.get('misura_b', 0)}"}.get(x.get("tipo"))
        if comm != "PERSA" and mis:
            d.text((LARGHEZZA - 10, y0 + 32), mis, font=F_NORMALE, fill=NERO, anchor="ra")
        if k < len(ied) - 1:
            d.line([8, y0 + h, LARGHEZZA - 8, y0 + h], fill=NERO)
    piede(d, stato, eta_s)
    return img


def pagina_schema(cfg, stato, eta_s):
    """Schema unifilare verticale: linea da pe -> sezionatori -> interruttori -> carico."""
    img, d = nuova_pagina()
    testata(d, cfg, "SCHEMA")
    ied = (stato or {}).get("ied", [])
    ordine = {"sezionatore": 0, "interruttore": 1}
    manovra = sorted([x for x in ied if x.get("tipo") in ordine], key=lambda x: ordine[x["tipo"]])
    misure = [x for x in ied if x.get("tipo") not in ordine]

    cx, y = 120, 44
    d.text((cx, y), cfg.get("linea", "linea 12 V"), font=F_PICCOLO, fill=NERO, anchor="mt")
    y += 18
    d.line([cx - 40, y, cx + 40, y], fill=NERO, width=4)          # sbarra
    alimentato = True
    passo = 58
    for x in manovra:
        st = stato_apparato(x)
        d.line([cx, y, cx, y + passo // 2 - 18], fill=NERO, width=3 if alimentato else 1)
        cy = y + passo // 2 + 4
        simbolo(d, x["tipo"], st, cx, cy)
        d.text((cx + 34, cy - 10), f"IED {x['id']}", font=F_NORMALE, fill=NERO)
        d.text((cx + 34, cy + 8), st.lower(), font=F_PICCOLO, fill=NERO)
        alimentato = alimentato and st == "CHIUSO"
        y = cy + 22
    # carico
    d.line([cx, y, cx, y + 18], fill=NERO, width=3 if alimentato else 1)
    cy = y + 36
    d.ellipse([cx - 18, cy - 18, cx + 18, cy + 18], outline=NERO, width=3, fill=NERO if alimentato else BIANCO)
    d.line([cx - 12, cy - 12, cx + 12, cy + 12], fill=BIANCO if alimentato else NERO, width=2)
    d.line([cx - 12, cy + 12, cx + 12, cy - 12], fill=BIANCO if alimentato else NERO, width=2)
    d.text((cx + 34, cy - 10), cfg.get("carico", "carico"), font=F_NORMALE, fill=NERO)
    d.text((cx + 34, cy + 8), "alimentato" if alimentato else "non alimentato", font=F_PICCOLO, fill=NERO)

    # riquadro misure
    xm = 270
    for k, x in enumerate(misure):
        y0 = 60 + k * 90
        d.rectangle([xm, y0, LARGHEZZA - 10, y0 + 76], outline=NERO, width=2)
        d.text((xm + 8, y0 + 6), f"IED {x['id']} misure", font=F_PICCOLO, fill=NERO)
        if x.get("comunicazione") == "PERSA":
            d.text((xm + 8, y0 + 30), "IGNOTO", font=F_GRANDE, fill=NERO)
        else:
            d.text((xm + 8, y0 + 26), f"A {x.get('misura_a', 0)}", font=F_GRANDE, fill=NERO)
            d.text((xm + 8, y0 + 52), f"B {x.get('misura_b', 0)}", font=F_NORMALE, fill=NERO)
    piede(d, stato, eta_s)
    return img


def pagina_immagine(cfg, stato, eta_s):
    """Immagine dell'utente (PNG/JPG), ridotta e retinata in bianco e nero."""
    img, d = nuova_pagina()
    c = cfg.get("display", {})
    didascalia = c.get("didascalia", "")
    altezza_utile = ALTEZZA - 24 - (22 if didascalia else 0)
    try:
        sorgente = Image.open(c["immagine"])
        sorgente = ImageOps.exif_transpose(sorgente).convert("L")
        sorgente = ImageOps.contain(sorgente, (LARGHEZZA, altezza_utile))
        bn = sorgente.convert("1")                     # Floyd-Steinberg
        img.paste(bn, ((LARGHEZZA - bn.width) // 2, (altezza_utile - bn.height) // 2))
    except (KeyError, OSError) as e:
        d.text((LARGHEZZA // 2, altezza_utile // 2), f"immagine non trovata\n{e.__class__.__name__}",
               font=F_NORMALE, fill=NERO, anchor="mm", align="center")
    if didascalia:
        d.text((LARGHEZZA // 2, altezza_utile + 4), didascalia, font=F_NORMALE, fill=NERO, anchor="mt")
    piede(d, stato, eta_s)
    return img


PAGINE = {"stato": pagina_stato, "schema": pagina_schema, "immagine": pagina_immagine}


def in_byte(img) -> bytes:
    """1 bit per pixel, MSB a sinistra, 1 = nero: il formato di drawBitmap() di GxEPD2."""
    return bytes(b ^ 0xFF for b in img.tobytes())


# --------------------------------------------------------------- uscite
class DisplayBridge:
    """Manda il frame allo sketch rtu_unoq_display attraverso arduino-router."""

    def __init__(self, bridge):
        self.bridge = bridge
        self.sul_display = None          # ultimo frame che lo sketch ha in memoria

    def mostra(self, frame: bytes, completo: bool) -> int:
        """Invia i blocchi cambiati e aggiorna. Ritorna il numero di blocchi inviati."""
        inviati = 0
        try:
            for off in range(0, BYTE_FRAME, BLOCCO):
                pezzo = frame[off:off + BLOCCO]
                if self.sul_display is None or self.sul_display[off:off + BLOCCO] != pezzo:
                    if not self.bridge.chiama("epd_blocco", off, pezzo):
                        raise RuntimeError(f"epd_blocco rifiutato a {off}")
                    inviati += 1
            self.bridge.chiama("epd_mostra", completo or self.sul_display is None)
            self.sul_display = frame
        except Exception:
            self.sul_display = None      # al prossimo giro rimanda tutto
            raise
        return inviati


class DisplayFile:
    """Al posto del display: salva un PNG (prove senza hardware)."""

    def __init__(self, percorso):
        self.percorso = percorso

    def mostra(self, frame: bytes, completo: bool) -> int:
        img = Image.frombytes("1", (LARGHEZZA, ALTEZZA), bytes(b ^ 0xFF for b in frame))
        img.save(self.percorso)
        return BYTE_FRAME // BLOCCO


# --------------------------------------------------------------- ciclo
class Pilota:
    """Decide quando aggiornare: un e-ink si consuma e lampeggia se lo aggiorni troppo."""

    def __init__(self, cfg, uscita, orologio=time.monotonic):
        c = cfg.get("display", {})
        self.cfg, self.uscita, self.adesso = cfg, uscita, orologio
        self.pagine = [p for p in c.get("pagine", ["stato", "schema"]) if p in PAGINE] or ["stato"]
        self.periodo_pagina = c.get("periodo_pagina_s", 60)
        self.intervallo_minimo = c.get("intervallo_minimo_s", 3)
        self.max_parziali = c.get("parziali_prima_del_completo", 30)
        self.ruota = c.get("ruota_180", False)
        self.indice = 0
        self.inizio_pagina = orologio()
        self.ultimo_frame = None
        self.ultimo_invio = -1e9
        self.parziali = 0

    def pagina_corrente(self, stato) -> str:
        if in_allarme(stato) and "stato" in self.pagine:
            return "stato"               # con un allarme resta sulla pagina di stato
        if self.adesso() - self.inizio_pagina >= self.periodo_pagina:
            self.indice = (self.indice + 1) % len(self.pagine)
            self.inizio_pagina = self.adesso()
        return self.pagine[self.indice]

    def passo(self, stato, eta_s):
        """Un giro: ritorna (pagina, 'completo'|'parziale'|None, blocchi inviati)."""
        nome = self.pagina_corrente(stato)
        img = PAGINE[nome](self.cfg, stato, eta_s)
        if self.ruota:
            img = img.rotate(180)
        frame = in_byte(img)
        if frame == self.ultimo_frame or self.adesso() - self.ultimo_invio < self.intervallo_minimo:
            return nome, None, 0
        cambio_pagina = getattr(self, "_pagina_prec", None) != nome
        completo = self.ultimo_frame is None or cambio_pagina or self.parziali >= self.max_parziali
        inviati = self.uscita.mostra(frame, completo)
        self.parziali = 0 if completo else self.parziali + 1
        self.ultimo_frame, self.ultimo_invio, self._pagina_prec = frame, self.adesso(), nome
        return nome, "completo" if completo else "parziale", inviati


def main():
    ap = argparse.ArgumentParser(description="Display e-ink della RTU")
    ap.add_argument("--config", required=True, help="stesso file di rtu.py (rtu.json)")
    ap.add_argument("--anteprima", help="salva la pagina in un PNG invece di usare il display")
    ap.add_argument("--stato", help="file di stato da usare per l'anteprima")
    ap.add_argument("--pagina", choices=list(PAGINE), help="pagina dell'anteprima")
    ap.add_argument("--socket", default=None, help="socket di arduino-router")
    a = ap.parse_args()
    cfg = json.load(open(a.config))
    imm = cfg.get("display", {}).get("immagine")
    if imm and not os.path.isabs(imm):         # percorso relativo: rispetto al file di config
        cfg["display"]["immagine"] = os.path.join(os.path.dirname(os.path.abspath(a.config)), imm)

    if a.anteprima:
        stato, eta = leggi_stato(a.stato or cfg.get("file_stato", "/run/rtu/stato.json"))
        if a.stato:
            eta = 0.0
        img = PAGINE[a.pagina or "stato"](cfg, stato, eta)
        img.save(a.anteprima)
        print(f"anteprima salvata in {a.anteprima}")
        return

    from bridge_router import SOCKET_ROUTER, BridgeRouter
    uscita = DisplayBridge(BridgeRouter.crea(a.socket or SOCKET_ROUTER))
    pilota = Pilota(cfg, uscita)
    percorso = cfg.get("file_stato", "/run/rtu/stato.json")
    print(f"display e-ink: pagine {pilota.pagine}, stato da {percorso}", flush=True)
    while True:
        stato, eta = leggi_stato(percorso)
        try:
            pagina, tipo, n = pilota.passo(stato, eta)
            if tipo:
                print(f"{time.strftime('%H:%M:%S')} {pagina}: aggiornamento {tipo}, {n} blocchi", flush=True)
        except Exception as e:                       # sketch non caricato, router fermo...
            print(f"{time.strftime('%H:%M:%S')} display non raggiungibile: {e}", file=sys.stderr, flush=True)
            time.sleep(5)
        time.sleep(1)


if __name__ == "__main__":
    main()
