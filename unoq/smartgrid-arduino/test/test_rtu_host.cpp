// Prova sul PC della logica della RTU (ModbusTcpSlave.h + LogicaRtu.h).
//
//   g++ -std=c++17 -Wall -Wextra -I../firmware/rtu_esp32 test_rtu_host.cpp -o test_rtu_host
//   ./test_rtu_host                 -> esegue i test unitari
//   ./test_rtu_host --server 15020  -> server Modbus TCP con la logica vera,
//                                      per provarlo con un client esterno (pymodbus)
#include <arpa/inet.h>
#include <netinet/in.h>
#include <sys/socket.h>
#include <unistd.h>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <vector>
#include "LogicaRtu.h"

static int fallimenti = 0;
#define VERIFICA(c) do { if (!(c)) { printf("FALLITO riga %d: %s\n", __LINE__, #c); fallimenti++; } } while (0)

// Costruisce un frame Modbus TCP
static std::vector<uint8_t> frame(uint16_t tid, uint8_t fc, std::vector<uint8_t> dati) {
  std::vector<uint8_t> f = {uint8_t(tid >> 8), uint8_t(tid), 0, 0, 0, 0, 1, fc};
  f.insert(f.end(), dati.begin(), dati.end());
  uint16_t l = f.size() - 6;
  f[4] = l >> 8; f[5] = l & 0xFF;
  return f;
}
static std::vector<uint8_t> a16(uint16_t a, uint16_t b) {
  return {uint8_t(a >> 8), uint8_t(a), uint8_t(b >> 8), uint8_t(b)};
}

// Simula un ciclo di campo con IED raggiungibili
static void popola(LogicaRtu& L, uint32_t ora, bool interruttoreChiuso) {
  uint16_t tipi[3] = {mappa::TIPO_INTERRUTTORE, mappa::TIPO_MISURE, mappa::TIPO_SEZIONATORE};
  for (uint8_t i = 0; i < 3; i++) {
    uint16_t ir[5] = {uint16_t(400 + i), uint16_t(700 + i), 10, tipi[i],
                      (i == 0 && interruttoreChiuso) ? mappa::POS_CHIUSO : mappa::POS_APERTO};
    bool di[3] = {i == 0 && interruttoreChiuso, false, true};
    L.aggiornaDaIed(i, ir, di, ora);
  }
}

static void testUnitari() {
  uint8_t out[modbus_tcp::MAX_ADU];
  LogicaRtu L;
  const uint8_t ids[3] = {1, 2, 3};
  L.configura(ids);
  L.adessoMs = 1000;

  // Prima di qualsiasi risposta: comunicazione persa
  VERIFICA(L.statoComunicazione(0) == mappa::COMM_PERSA);

  popola(L, 1000, false);
  VERIFICA(L.statoComunicazione(0) == mappa::COMM_OK);

  // FC04: misure IED 1 (indirizzo 100, 7 registri)
  auto f = frame(7, 0x04, a16(100, 7));
  size_t n = modbus_tcp::elabora(f.data(), f.size(), out, L);
  VERIFICA(n == 9 + 14);
  VERIFICA(out[0] == 0 && out[1] == 7);                  // stesso transaction id
  VERIFICA(out[7] == 0x04 && out[8] == 14);
  VERIFICA(((out[9] << 8) | out[10]) == 400);           // misura A
  VERIFICA(((out[9 + 2 * 5] << 8) | out[10 + 2 * 5]) == mappa::COMM_OK);

  // FC02: discrete IED 1
  f = frame(8, 0x02, a16(100, 3));
  n = modbus_tcp::elabora(f.data(), f.size(), out, L);
  VERIFICA(n == 10 && out[9] == 0b100);                  // solo "comm ok"

  // Indirizzo inesistente -> eccezione 02
  f = frame(9, 0x04, a16(150, 1));
  n = modbus_tcp::elabora(f.data(), f.size(), out, L);
  VERIFICA(n == 9 && out[7] == 0x84 && out[8] == 0x02);

  // Funzione non supportata -> eccezione 01
  f = frame(10, 0x2B, a16(0, 1));
  n = modbus_tcp::elabora(f.data(), f.size(), out, L);
  VERIFICA(n == 9 && out[7] == 0xAB && out[8] == 0x01);

  // Frame con lunghezza incoerente -> scartato
  f = frame(11, 0x04, a16(100, 1));
  f[5] += 1;
  VERIFICA(modbus_tcp::elabora(f.data(), f.size(), out, L) == 0);

  // Comando di chiusura dell'interruttore (FC05 su 100) -> accettato, pendente
  f = frame(12, 0x05, a16(100, 0xFF00));
  n = modbus_tcp::elabora(f.data(), f.size(), out, L);
  VERIFICA(n == 12 && out[7] == 0x05);
  VERIFICA(L.ied[0].comandoPendente && L.ied[0].comandoChiudi);

  // Valore di coil non valido -> eccezione 03
  f = frame(13, 0x05, a16(100, 0x1234));
  n = modbus_tcp::elabora(f.data(), f.size(), out, L);
  VERIFICA(n == 9 && out[8] == 0x03);

  // Interblocco: con l'interruttore chiuso il sezionatore (IED 3, coil 300) e' bloccato
  L.ied[0].comandoPendente = false;
  popola(L, 1500, true);
  f = frame(14, 0x05, a16(300, 0xFF00));
  n = modbus_tcp::elabora(f.data(), f.size(), out, L);
  VERIFICA(n == 9 && out[7] == 0x85 && out[8] == 0x04);
  VERIFICA(L.comandiRifiutati == 1);

  // Con l'interruttore aperto il sezionatore si manovra
  popola(L, 2000, false);
  L.adessoMs = 2000;
  n = modbus_tcp::elabora(f.data(), f.size(), out, L);
  VERIFICA(n == 12 && L.ied[2].comandoPendente);

  // L'IED di misura non ha nulla da manovrare
  f = frame(15, 0x05, a16(200, 0xFF00));
  n = modbus_tcp::elabora(f.data(), f.size(), out, L);
  VERIFICA(n == 9 && out[8] == 0x02);

  // Scatto presente: chiusura rifiutata, reset accettato
  L.ied[0].scatto = true;
  f = frame(16, 0x05, a16(100, 0xFF00));
  n = modbus_tcp::elabora(f.data(), f.size(), out, L);
  VERIFICA(n == 9 && out[8] == 0x04);
  f = frame(17, 0x05, a16(101, 0xFF00));
  n = modbus_tcp::elabora(f.data(), f.size(), out, L);
  VERIFICA(n == 12 && L.ied[0].resetPendente);

  // Degradata: ultimo tentativo fallito ma risposta recente
  L.adessoMs = 2100;
  L.registraFallimento(1);
  VERIFICA(L.statoComunicazione(1) == mappa::COMM_DEGRADATA);
  // Persa dopo 5 s senza risposte
  L.adessoMs = 2000 + LogicaRtu::TIMEOUT_MS;
  VERIFICA(L.statoComunicazione(1) == mappa::COMM_PERSA);
  // Comando verso IED irraggiungibile -> rifiutato
  f = frame(18, 0x05, a16(100, 0x0000));
  n = modbus_tcp::elabora(f.data(), f.size(), out, L);
  VERIFICA(n == 9 && out[8] == 0x04);

  // Riallineamento: l'interruttore si apre da solo (scatto) -> il coil torna a 0
  LogicaRtu L2;
  L2.configura(ids);
  popola(L2, 100, true);
  VERIFICA(L2.ied[0].comandoChiudi == true);
  popola(L2, 200, false);
  VERIFICA(L2.ied[0].comandoChiudi == false);

  // Wrap di millis(): 49 giorni dopo il conto deve restare corretto
  LogicaRtu L3;
  L3.configura(ids);
  popola(L3, 0xFFFFFF00u, false);
  L3.adessoMs = 0x00000100u;       // 512 ms dopo, oltre il wrap
  VERIFICA(L3.statoComunicazione(0) == mappa::COMM_OK);

  printf(fallimenti ? "TEST FALLITI: %d\n" : "Tutti i test unitari superati\n", fallimenti);
}

// Server Modbus TCP minimale sul PC, con la stessa logica della RTU
static void server(int porta) {
  LogicaRtu L;
  const uint8_t ids[3] = {1, 2, 3};
  L.configura(ids);
  L.adessoMs = 1000;
  popola(L, 1000, false);

  int s = socket(AF_INET, SOCK_STREAM, 0);
  int si = 1;
  setsockopt(s, SOL_SOCKET, SO_REUSEADDR, &si, sizeof(si));
  sockaddr_in a{};
  a.sin_family = AF_INET;
  a.sin_port = htons(porta);
  a.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
  if (bind(s, (sockaddr*)&a, sizeof(a)) || listen(s, 1)) { perror("bind"); exit(1); }
  printf("pronto su %d\n", porta);
  fflush(stdout);
  for (;;) {
    int c = accept(s, nullptr, nullptr);
    uint8_t in[modbus_tcp::MAX_ADU], out[modbus_tcp::MAX_ADU];
    size_t nIn = 0;
    for (;;) {
      ssize_t r = recv(c, in + nIn, 1, 0);
      if (r <= 0) break;
      nIn++;
      size_t att = modbus_tcp::lunghezzaFrame(in, nIn);
      if (att && (att < 8 || att > modbus_tcp::MAX_ADU)) break;
      if (att && nIn == att) {
        size_t n = modbus_tcp::elabora(in, nIn, out, L);
        if (n) send(c, out, n, 0);
        nIn = 0;
      }
    }
    close(c);
  }
}

int main(int argc, char** argv) {
  if (argc == 3 && strcmp(argv[1], "--server") == 0) { server(atoi(argv[2])); return 0; }
  testUnitari();
  return fallimenti ? 1 : 0;
}
