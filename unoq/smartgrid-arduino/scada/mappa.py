"""Mappa Modbus aggregata della RTU (copia di firmware/rtu_esp32/MappaRtu.h).

Se cambi la mappa nel firmware, cambiala anche qui.
"""

TIPO_INTERRUTTORE, TIPO_MISURE, TIPO_SEZIONATORE = 1, 2, 3
NOMI_TIPO = {0: "?", 1: "interruttore", 2: "misure", 3: "sezionatore"}

POS_APERTO, POS_MOVIMENTO, POS_CHIUSO = 0, 1, 2
NOMI_POSIZIONE = {0: "aperto", 1: "in movimento", 2: "chiuso"}

COMM_PERSA, COMM_DEGRADATA, COMM_OK = 0, 1, 2
NOMI_COMM = {0: "PERSA", 1: "DEGRADATA", 2: "OK"}

N_IED = 3
PASSO = 100


def base(posizione: int) -> int:
    """Primo indirizzo del blocco di un IED (posizione 1..N_IED)."""
    return posizione * PASSO


# Indirizzi della RTU stessa (input register)
RTU_IR_UPTIME, RTU_IR_CICLI, RTU_IR_N_IED, RTU_IR_CMD_RIFIUTATI = 0, 1, 2, 3
RTU_N_IR = 4

# Offset nel blocco di ogni IED
IR_MISURA_A, IR_MISURA_B, IR_HB_CONTATI, IR_TIPO, IR_POSIZIONE, IR_STATO_COMM, IR_ERRORI = range(7)
N_IR = 7
DI_CHIUSO, DI_SCATTO, DI_COMM_OK = range(3)
N_DI = 3
CO_COMANDO, CO_RESET = range(2)
N_CO = 2

# Codici di eccezione Modbus
OK = 0
ECC_FUNZIONE, ECC_INDIRIZZO, ECC_VALORE, ECC_GUASTO_DISPOSITIVO = 1, 2, 3, 4
NOMI_ECCEZIONE = {
    1: "funzione non supportata",
    2: "indirizzo inesistente",
    3: "valore non valido",
    4: "comando rifiutato dal dispositivo",
}
