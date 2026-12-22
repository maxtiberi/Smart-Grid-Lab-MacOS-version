// =====================================================================
// Contenitore RTU Smart Grid - Arduino UNO Q + Modulino Pixels + OLED 0.96"
// Per Bambu Lab A1 (ugello 0,4), PLA o PETG, senza supporti.
//
//   parte = "base"     scatola con le 4 colonnine per la UNO Q
//   parte = "coperchio"  piastra con finestra per le luci del Pixels e
//                        finestra per l'OLED, gia' capovolta per la stampa
//   parte = "staffa"   barretta che tiene l'OLED contro il coperchio
//   parte = "assieme"  vista d'insieme (non da stampare)
//
// Viti: tutte M3 autofilettanti (o M3 normali nei fori da 2,6 mm della plastica)
//   4 x M3x6  UNO Q sulle colonnine        4 x M3x10  coperchio sulla base
//   2 x M3x8  staffa OLED
// Il Pixels si incastra su 4 perni (fori 3,2 mm del modulino): una goccia di
// colla a caldo o una punta di saldatore sul perno lo fissa.
//
// Misure da controllare col calibro prima della stampa (sono parametri qui sotto):
//   usbc_y        centro della USB-C dal bordo lungo dei pin analogici
//   oled_*        scheda e vetro del tuo OLED HW-239
//   pixels_led_*  riga dei LED sul Pixels
// =====================================================================

parte = "assieme";            // base | coperchio | staffa | assieme
etichetta = "RTU1";           // testo inciso sul coperchio

$fn = 48;
eps = 0.01;

// ------------------------------------------------- scheda UNO Q (formato UNO)
pcb = [68.58, 53.34, 1.6];
// fori standard UNO, origine nell'angolo lato USB / lato pin analogici
fori_uno = [[13.97, 2.54], [15.24, 50.80], [66.04, 7.62], [66.04, 35.56]];
foro_pilota = 2.6;           // M3 autofilettante nella plastica
colonnina_h = 5;             // spazio sotto la scheda (componenti sotto < 2 mm)
colonnina_d = 6.5;

// USB-C sul lato corto: finestra larga per tollerare la posizione
usbc_y = 30;                 // centro dal bordo lungo dei pin analogici (DA MISURARE)
usbc_larghezza = 32;         // larga apposta finche' usbc_y non e' misurato
usbc_altezza = 10;

// ------------------------------------------------- scatola
parete = 2.4;                // 6 perimetri da 0,4
fondo = 2.0;
interno = [80, 60];          // spazio utile in pianta
h_interna = 28;              // dal fondo al sotto del coperchio
gioco_pcb = 1.5;             // distanza scheda - parete lato USB
spessore_coperchio = 2.4;
labbro_h = 4;                // bordo interno del coperchio che centra la base
gioco = 0.25;
angolo = 7.5;                // blocchetto d'angolo con la vite del coperchio
z_blocchetto = 18;           // da qui in su: sopra i connettori della UNO Q

// ------------------------------------------------- Modulino Pixels (ABX00109)
pixels = [41, 25.36, 1.6];
pixels_fori = [32, 16];      // interasse fori 3,2 mm
pixels_centro = [24, 30];  // nel riferimento interno della scatola
pixels_distanza = 1.5;       // dal sotto del coperchio alla faccia dei LED
pixels_led_lungh = 34;       // finestra per la riga di 8 LED
pixels_led_larg = 4.5;
pixels_led_dy = 0;           // spostamento della riga dei LED dal centro scheda

// ------------------------------------------------- OLED 0.96" SSD1306 (HW-239)
oled = [27.3, 27.8, 1.6];    // scheda
oled_vetro_h = 1.6;          // spessore del vetro sopra la scheda
oled_finestra = [25, 14];    // area attiva 21,7 x 10,9: margine 1,5 mm
oled_finestra_dy = 1.0;      // area attiva spostata verso i pin (DA CONTROLLARE)
oled_centro = [62, 30];
oled_staffa_dx = -8;         // staffa spostata di lato: non tocca i 4 pin dell'OLED
oled_staffa_dy = 18.2;       // colonnine della staffa sopra e sotto la scheda

// ------------------------------------------------- derivate
esterno = [interno[0] + 2 * parete, interno[1] + 2 * parete];
h_base = fondo + h_interna;
pcb_origine = [gioco_pcb, (interno[1] - pcb[1]) / 2];   // nel riferimento interno
fori_coperchio = [[angolo / 2, angolo / 2], [interno[0] - angolo / 2, angolo / 2],
                  [angolo / 2, interno[1] - angolo / 2],
                  [interno[0] - angolo / 2, interno[1] - angolo / 2]];

module arrotondato(d, r = 3) {
    offset(r) offset(-r) square(d);
}

// ===================================================================== BASE
module base() {
    difference() {
        union() {
            // guscio
            difference() {
                linear_extrude(h_base) arrotondato(esterno);
                translate([parete, parete, fondo])
                    linear_extrude(h_base) square(interno);
            }
            translate([parete, parete, 0]) {
                // colonnine della UNO Q
                for (f = fori_uno)
                    translate([pcb_origine[0] + f[0], pcb_origine[1] + f[1], 0])
                        cylinder(d = colonnina_d, h = fondo + colonnina_h);
                // blocchetti d'angolo con smusso a 45 gradi: si stampano senza supporti
                for (p = fori_coperchio)
                    translate([p[0], p[1], 0]) blocchetto();
            }
        }
        translate([parete, parete, 0]) {
            for (f = fori_uno)
                translate([pcb_origine[0] + f[0], pcb_origine[1] + f[1], 1.2])
                    cylinder(d = foro_pilota, h = 20);
            for (p = fori_coperchio)
                translate([p[0], p[1], h_base - 10]) cylinder(d = foro_pilota, h = 11);
        }
        // USB-C sul lato corto
        z_usb = fondo + colonnina_h + pcb[2] + 1.6;
        translate([-eps, parete + pcb_origine[1] + usbc_y - usbc_larghezza / 2,
                   z_usb - usbc_altezza / 2])
            cube([parete + 2 * eps, usbc_larghezza, usbc_altezza]);
        // feritoie di aerazione sui lati lunghi
        for (x = [14 : 5 : interno[0] - 10], lato = [0, 1])
            translate([parete + x, lato ? esterno[1] - parete - eps : -eps, fondo + 12])
                cube([2, parete + 2 * eps, 12]);
        // feritoie sul fondo, sotto la zona del processore
        for (x = [22 : 5 : 52])
            translate([parete + pcb_origine[0] + x, parete + 18, -eps])
                cube([2, 24, fondo + 2 * eps]);
    }
}

module blocchetto() {
    // quadrato attaccato all'angolo, da z_blocchetto alla cima, con una piramide
    // rovesciata sotto (pendenza oltre 60 gradi): si stampa senza supporti
    s = angolo;
    translate([-s / 2, -s / 2, z_blocchetto]) cube([s, s, h_base - z_blocchetto]);
    hull() {
        translate([-s / 2, -s / 2, z_blocchetto]) cube([s, s, eps]);
        translate([0, 0, z_blocchetto - s]) cylinder(d = 0.5, h = eps);
    }
}

// ================================================================ COPERCHIO
// costruito nella posizione di montaggio: z = 0 sotto il coperchio
module coperchio_montato() {
    difference() {
        union() {
            linear_extrude(spessore_coperchio) arrotondato(esterno);
            // labbro interno, interrotto agli angoli
            translate([parete, parete, -labbro_h]) labbro();
            translate([parete, parete, 0]) {
                // perni del Pixels
                for (sx = [-1, 1], sy = [-1, 1])
                    translate([pixels_centro[0] + sx * pixels_fori[0] / 2,
                               pixels_centro[1] + sy * pixels_fori[1] / 2, 0]) {
                        translate([0, 0, -pixels_distanza]) cylinder(d = 6, h = pixels_distanza + eps);
                        translate([0, 0, -pixels_distanza - pixels[2] - 1.5])
                            cylinder(d = 2.9, h = pixels[2] + 1.5 + eps);
                    }
                // OLED: due colonnine per la staffa (centrano anche in Y) e due sponde in X
                for (sy = [-1, 1])
                    translate([oled_centro[0] + oled_staffa_dx, oled_centro[1] + sy * oled_staffa_dy, 0])
                        mirror([0, 0, 1]) cylinder(d = 7, h = oled_vetro_h + oled[2]);
                for (sx = [-1, 1])
                    translate([oled_centro[0] + sx * (oled[0] / 2 + 0.4) - (sx < 0 ? 1.2 : 0),
                               oled_centro[1] - 6, -(oled_vetro_h + oled[2])])
                        cube([1.2, 12, oled_vetro_h + oled[2] + eps]);
            }
        }
        translate([parete, parete, 0]) {
            // finestra LED, svasata verso l'esterno
            translate([pixels_centro[0], pixels_centro[1] + pixels_led_dy, 0])
                finestra([pixels_led_lungh, pixels_led_larg]);
            // finestra OLED
            translate([oled_centro[0], oled_centro[1] + oled_finestra_dy, 0])
                finestra(oled_finestra);
            // fori viti coperchio, svasati per M3 a testa piana
            for (p = fori_coperchio)
                translate([p[0], p[1], -labbro_h - 1]) {
                    cylinder(d = 3.4, h = 20);
                    translate([0, 0, labbro_h + 1 + spessore_coperchio - 1.7])
                        cylinder(d1 = 3.4, d2 = 6.6, h = 1.7 + eps);
                }
            // fori pilota staffa OLED
            for (sy = [-1, 1])
                translate([oled_centro[0] + oled_staffa_dx, oled_centro[1] + sy * oled_staffa_dy,
                           -(oled_vetro_h + oled[2]) - 1])
                    cylinder(d = foro_pilota, h = oled_vetro_h + oled[2] + spessore_coperchio - 0.6);
            // scritte incise sopra
            incisioni();
        }
    }
}

module finestra(d) {
    // dritta per 1 mm, poi svasata a 45 gradi verso l'alto: si vede anche di lato
    hull() {
        translate([-d[0] / 2, -d[1] / 2, -10]) cube([d[0], d[1], 10 + 1]);
        translate([-d[0] / 2 - (spessore_coperchio - 1), -d[1] / 2 - (spessore_coperchio - 1),
                   spessore_coperchio])
            cube([d[0] + 2 * (spessore_coperchio - 1), d[1] + 2 * (spessore_coperchio - 1), eps]);
    }
}

module labbro() {
    l = 1.2;
    a = angolo + 1;
    difference() {
        translate([gioco, gioco, 0]) cube([interno[0] - 2 * gioco, interno[1] - 2 * gioco, labbro_h]);
        translate([gioco + l, gioco + l, -1])
            cube([interno[0] - 2 * (gioco + l), interno[1] - 2 * (gioco + l), labbro_h + 2]);
        // angoli liberi per i blocchetti
        for (p = [[0, 0], [interno[0] - a, 0], [0, interno[1] - a], [interno[0] - a, interno[1] - a]])
            translate([p[0] - 1, p[1] - 1, -1]) cube([a + 1, a + 1, labbro_h + 2]);
    }
}

module incisioni() {
    prof = 0.6;
    z = spessore_coperchio - prof;
    translate([0, 0, z]) linear_extrude(prof + 1) {
        translate([pixels_centro[0], pixels_centro[1] + 9])
            text("QUADRO", size = 3.6, font = "Liberation Sans:style=Bold", halign = "center");
        translate([pixels_centro[0], pixels_centro[1] - 9])
            text("ROSSO in tensione", size = 2.8, font = "Liberation Sans", halign = "center");
        translate([pixels_centro[0], pixels_centro[1] - 13.5])
            text("VERDE sezionato", size = 2.8, font = "Liberation Sans", halign = "center");
        translate([interno[0] / 2, interno[1] - 9])
            text(etichetta, size = 6, font = "Liberation Sans:style=Bold", halign = "center");
        translate([interno[0] / 2, 3.5])
            text("SMART GRID LAB", size = 3, font = "Liberation Sans", halign = "center");
    }
}

// ================================================================== STAFFA
module staffa() {
    l = 2 * oled_staffa_dy;
    difference() {
        hull() for (sx = [-1, 1]) translate([sx * l / 2, 0, 0]) cylinder(d = 7, h = 2.5);
        for (sx = [-1, 1]) translate([sx * l / 2, 0, -1]) cylinder(d = 3.4, h = 5);
    }
}

// ================================================================== USCITA
if (parte == "base") base();
else if (parte == "coperchio")
    // capovolto: la faccia con le scritte sul piatto, nessun supporto
    translate([0, esterno[1], spessore_coperchio]) rotate([180, 0, 0]) coperchio_montato();
else if (parte == "staffa") staffa();
else {
    color("SteelBlue") base();
    color("ForestGreen", 0.9)
        translate([parete + pcb_origine[0], parete + pcb_origine[1], fondo + colonnina_h])
            cube(pcb);
    color("Gainsboro", 0.85) translate([0, 0, h_base + 8]) coperchio_montato();
    color("Teal") translate([parete + pixels_centro[0] - pixels[0] / 2,
                             parete + pixels_centro[1] - pixels[1] / 2,
                             h_base + 8 - pixels_distanza - pixels[2]]) cube(pixels);
    color("Navy") translate([parete + oled_centro[0] - oled[0] / 2,
                             parete + oled_centro[1] - oled[1] / 2,
                             h_base + 8 - oled_vetro_h - oled[2]]) cube(oled);
}
