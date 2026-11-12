'use strict';
// Come il driver reale raggiunge i router: dall'host o «dentro» la rete di management di containerlab.
//
// Su Linux i router (192.168.30.x) sono raggiungibili dall'host: gnmic e ssh girano lì, il netem si applica con
// `sudo nsenter … tc`. Su macOS (OrbStack, Docker Desktop) gli IP dei container NON sono raggiungibili dall'host e
// Docker gira in una macchina virtuale (niente PID, niente nsenter): in modalità «docker» tutto passa da `docker exec`:
//   · gnmic  → nel container gnmic (ha /app/gnmic ed è sulla rete di management)
//   · ssh    → in un container con il client ssh (RTU1); la password arriva con SSH_ASKPASS (OpenSSH ≥ 8.4), niente sshpass
//   · netem  → `docker exec <router> tc …` (i container SR-SIM sono privilegiati e hanno tc)
// Modalità: NET_ACCESS=auto|host|docker, oppure lab.networkAccess.mode in config.json (default auto: prova prima l'host).
const NAME = /^[\w.-]+$/;

function create({ gnmic, sshpass = 'sshpass', pass, env = process.env, conf = {}, mode }) {
  const requested = String(mode || env.NET_ACCESS || conf.mode || 'auto').toLowerCase();
  const gc = String(env.NET_CONTAINER || conf.gnmicContainer || 'gnmic'), gb = String(conf.gnmicBinary || '/app/gnmic');
  const sc = String(env.NET_SSH_CONTAINER || conf.sshContainer || 'RTU1');
  for (const c of [gc, sc]) if (!NAME.test(c)) throw new Error('nome di container non valido: ' + c);
  let cur = requested === 'docker' ? 'docker' : 'host';
  const ASKPASS = '/tmp/.askpass';
  return {
    get mode() { return cur; },
    gnmicContainer: gc, sshContainer: sc,
    // Traduce un comando «logico» (gnmic / sshpass ssh …) in quello da eseguire con la modalità attuale.
    translate(cmd, args, input) {
      if (cur !== 'docker') return [cmd, args, input];
      if (cmd === gnmic) return ['docker', ['exec', '-i', gc, gb, ...args], input];
      if (cmd === sshpass) {
        const i = args.indexOf('ssh'); if (i < 0) return [cmd, args, input];
        return ['docker', ['exec', '-i', '-e', `SSH_ASKPASS=${ASKPASS}`, '-e', 'SSH_ASKPASS_REQUIRE=force', '-e', `SSHPW=${pass}`, sc, 'ssh', ...args.slice(i + 1)], input];
      }
      return [cmd, args, input];
    },
    // Prepara lo script che consegna la password a ssh (solo modalità docker). `run` è l'esecutore reale.
    async prepareSsh(run) {
      if (cur !== 'docker') return { ok: true };
      return run('docker', ['exec', sc, 'sh', '-c', `printf '#!/bin/sh\\necho "$SSHPW"\\n' > ${ASKPASS} && chmod 700 ${ASKPASS}`]);
    },
    // Sceglie la modalità con una lettura gNMI vera verso un router: prima dall'host, poi dal container.
    async detect(run, probeArgs) {
      if (requested === 'host' || requested === 'docker') { cur = requested; return cur; }
      if ((await run(gnmic, probeArgs)).ok) { cur = 'host'; return cur; }
      cur = (await run('docker', ['exec', gc, gb, ...probeArgs])).ok ? 'docker' : 'host';
      return cur;
    },
  };
}
module.exports = { create };
