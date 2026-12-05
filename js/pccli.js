// PC Command Prompt (cmd) 엔진 — KP-100의 실제 콘솔.
// ping / tracert / ipconfig / arp -a / route print / nslookup / telnet / NTP 등
// 호스트에서 치는 명령어를 시뮬레이션 신호로 실행한다.

import { isValidIP, networkAddress, ipToInt } from './ip.js';
import { primaryIP } from './topology.js';
import { pingTrace, tracerouteTrace, dhcpExchange, dnsQuery, tcpConnect, ntpSync } from './engine.js';

export function createPcSession() {
  return { history: [], cwd: 'C:\\' };
}

function macDash(mac) {
  return String(mac || '').replaceAll(':', '-');
}

function firstDnsServer(state, device) {
  const cfgIp = device.net?.dnsServer;
  if (cfgIp) {
    const byIp = state.devices.find(d => primaryIP(d) === cfgIp);
    if (byIp) return byIp;
  }
  return state.devices.find(d => d.type === 'server' && d.dnsEnabled !== false) || null;
}

function resolveHost(state, device, token) {
  if (!token) return null;
  if (isValidIP(token)) return { ip: token, hostname: null, dnsTrace: null, dnsServerIp: null };
  const server = firstDnsServer(state, device);
  if (server) {
    const res = dnsQuery(state, device.id, primaryIP(server), token);
    if (res.success && res.answerIp) return { ip: res.answerIp, hostname: token, dnsTrace: res, dnsServerIp: primaryIP(server) };
  }
  const found = state.devices.find(d => d.label.toLowerCase() === String(token).toLowerCase() || (d.hostname || '').toLowerCase() === String(token).toLowerCase());
  if (found) return { ip: primaryIP(found) || null, hostname: token, dnsTrace: null, dnsServerIp: null };
  return null;
}

function mergeTraces(a, b) {
  if (!a) return b;
  if (!b) return a;
  const base = (a.events || []).reduce((m, e) => Math.max(m, e.t), 0);
  return {
    ...b,
    events: [
      ...(a.events || []).map(e => ({ ...e, phase: e.phase || 'dns' })),
      ...(b.events || []).map(e => ({ ...e, t: Number((base + e.t).toFixed(3)) })),
    ],
    hops: [...(a.hops || []), ...(b.hops || [])],
    signalHops: [...(a.signalHops || []), ...(b.signalHops || [])],
  };
}

function ipconfigText(device, all) {
  const net = device.net || {};
  const lines = [];
  if (all) {
    lines.push(`Host Name . . . . . . . . . . . . : ${device.hostname || device.label}`);
    lines.push(`Physical Address. . . . . . . . . : ${macDash(device.mac)}`);
    lines.push(`DHCP Enabled. . . . . . . . . . . : ${net.dhcp ? 'Yes' : 'No'}`);
    if (net.dhcpServer) lines.push(`DHCP Server . . . . . . . . . . . : ${net.dhcpServer}`);
    lines.push('');
  }
  lines.push('Ethernet adapter Ethernet0:');
  lines.push('');
  lines.push(`   IPv4 Address. . . . . . . . . . : ${net.ip || '(none)'}`);
  lines.push(`   Subnet Mask . . . . . . . . . . : ${net.mask || '(none)'}`);
  lines.push(`   Default Gateway . . . . . . . . : ${net.gateway || '(none)'}`);
  if (all) {
    if (net.dnsServer) lines.push(`   DNS Servers . . . . . . . . . . : ${net.dnsServer}`);
    if (net.ntpServer) lines.push(`   NTP Server  . . . . . . . . . . : ${net.ntpServer}`);
  }
  return lines.join('\n');
}

function pcClock(device) {
  if (device.ntpClock?.syncedAtEpoch) {
    return new Date(device.ntpClock.syncedAtEpoch + (Date.now() - (device.ntpClock.syncedReal || Date.now())));
  }
  return new Date();
}

const pad2 = (n) => String(n).padStart(2, '0');

export function executePcCommand(state, device, session, rawInput) {
  const raw = String(rawInput ?? '');
  const trimmed = raw.trim();
  if (trimmed) session.history.push(trimmed);
  if (!trimmed) return { output: '' };

  const tokens = trimmed.split(/\s+/);
  const cmd = tokens[0].toLowerCase();
  const rest = tokens.slice(1);
  const net = device.net || (device.net = { ip: '', mask: '', gateway: '', dhcp: false });

  if (cmd === 'cls' || cmd === 'clr') return { output: '', meta: { clear: true } };
  if (cmd === 'exit') return { output: '', meta: { closeWindow: true } };
  if (cmd === 'help' || cmd === '?') {
    return {
      output: [
        'Supported commands:',
        '  ping <host> [-n count]      Echo round-trip',
        '  tracert <host>              Trace route',
        '  ipconfig [/all|/renew|/release]',
        '  arp -a                      Show ARP cache',
        '  route print                 Show IPv4 route table',
        '  nslookup <name> [server]    DNS query',
        '  telnet <host> [port]        TCP connect test',
        '  ntpdate <server>            NTP time sync',
        '  w32tm /resync               NTP time sync (configured server)',
        '  hostname                    Print host name',
        '  time / date                 Current time / date',
        '  dir / cd                    Directory listing / current directory',
        '  cls / exit                  Clear screen / close window',
      ].join('\n'),
    };
  }
  if (cmd === 'echo') {
    const text = rest.join(' ');
    if (/^(off|on)$/i.test(text)) return { output: '' };
    return { output: text };
  }
  if (cmd === 'hostname') return { output: device.hostname || device.label };
  if (cmd === 'ver') return { output: 'Kopolio Command Prompt  [KP-100]' };
  if (cmd === 'dir') {
    return {
      output: [
        ` Directory of ${session.cwd || 'C:\\'}`,
        '',
        '<DIR>         Desktop',
        '<DIR>         Documents',
        '      1,024   hosts.txt',
        '      2,048   lab-notes.txt',
        '               2 File(s)          2 Dir(s)',
      ].join('\n'),
    };
  }
  if (cmd === 'cd') return { output: session.cwd || 'C:\\' };
  if (cmd === 'time') {
    const d = pcClock(device);
    return { output: rest[0] === '/t' ? `Current Time: ${pad2(d.getHours())}:${pad2(d.getMinutes())}` : `Current Time: ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}` };
  }
  if (cmd === 'date') {
    const d = pcClock(device);
    return { output: `Current Date: ${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}` };
  }

  if (cmd === 'ping') {
    if (!rest.length) return { output: 'Usage: ping [-n count] <host>' };
    let count = 4;
    let target = null;
    for (let i = 0; i < rest.length; i++) {
      if (rest[i].toLowerCase() === '-n' && rest[i + 1]) { count = Math.max(1, parseInt(rest[i + 1], 10) || 4); i++; }
      else if (!target) target = rest[i];
    }
    if (!target) return { output: 'Usage: ping [-n count] <host>' };
    const resolved = resolveHost(state, device, target);
    if (!resolved?.ip) return { output: `Ping request could not find host ${target}. Please check the name and try again.` };
    const trace = pingTrace(state, device.id, resolved.ip, { count });
    const ttl = trace.request?.signal?.ttl ?? 128;
    const lines = trace.attempts.map(a => {
      if (a.success) return `Reply from ${resolved.ip}: bytes=32 time<1ms TTL=${ttl}`;
      if (a.reason === 'arp-first-timeout') return 'Request timed out.';
      if (a.requestSuccess) return `Reply from ${net.gateway || resolved.ip}: Destination host unreachable.`;
      return 'Request timed out.';
    });
    const lost = trace.totalPackets - trace.receivedPackets;
    const pct = trace.totalPackets ? Math.floor((lost * 100) / trace.totalPackets) : 0;
    const suffix = [
      ...lines,
      '',
      `Ping statistics for ${resolved.ip}:`,
      `    Packets: Sent = ${trace.totalPackets}, Received = ${trace.receivedPackets}, Lost = ${lost} (${pct}% loss),`,
    ];
    const merged = mergeTraces(resolved.dnsTrace, trace);
    return {
      output: [`Pinging ${target}${resolved.hostname ? ` [${resolved.ip}]` : ''} with 32 bytes of data:`, ...suffix].join('\n'),
      meta: { pingInfo: { prefix: [], suffix: [`Pinging ${target}${resolved.hostname ? ` [${resolved.ip}]` : ''} with 32 bytes of data:`, ...suffix], trace: merged, dstIP: resolved.ip } },
    };
  }

  if (cmd === 'tracert' || cmd === 'traceroute') {
    if (!rest[0]) return { output: 'Usage: tracert <host>' };
    const resolved = resolveHost(state, device, rest[0]);
    if (!resolved?.ip) return { output: `Unable to resolve target system name ${rest[0]}.` };
    const tr = tracerouteTrace(state, device.id, resolved.ip, 30);
    const anim = pingTrace(state, device.id, resolved.ip);
    const merged = mergeTraces(resolved.dnsTrace, anim);
    const suffix = tr.hops.map(h => h.status === 'timeout'
      ? `  ${h.ttl}     *        *        *     Request timed out.`
      : `  ${h.ttl}    <1 ms    <1 ms    <1 ms  ${h.ip}`);
    suffix.push('', 'Trace complete.');
    return {
      output: [`Tracing route to ${rest[0]} [${resolved.ip}] over a maximum of 30 hops:`, '', ...suffix].join('\n'),
      meta: { traceInfo: { prefix: [], suffix: [`Tracing route to ${rest[0]} [${resolved.ip}] over a maximum of 30 hops:`, '', ...suffix], trace: merged, dstIP: resolved.ip } },
    };
  }

  if (cmd === 'ipconfig') {
    const opt = (rest[0] || '').toLowerCase();
    if (opt === '/all') return { output: ipconfigText(device, true) };
    if (opt === '/release') {
      net.ip = ''; net.mask = ''; net.gateway = '';
      return { output: 'Ethernet adapter Ethernet0:\n\n   IPv4 Address. . . . . . . . . . : (released)' };
    }
    if (opt === '/renew') {
      const res = dhcpExchange(state, device.id);
      if (!res.success) {
        return { output: `An error occurred while renewing interface Ethernet0: ${res.reason}` };
      }
      return {
        output: ipconfigText(device, false),
        meta: { pingInfo: { prefix: [], suffix: [ipconfigText(device, false)], trace: res, dstIP: res.assignedIp || '' } },
      };
    }
    return { output: ipconfigText(device, false) };
  }

  if (cmd === 'arp') {
    const cache = device.arpCache || {};
    const ips = Object.keys(cache).sort((a, b) => (ipToInt(a) || 0) - (ipToInt(b) || 0));
    if (!ips.length) return { output: 'No ARP Entries Found.' };
    return {
      output: [
        `Interface: ${net.ip || '(none)'} --- 0x2`,
        '  Internet Address      Physical Address      Type',
        ...ips.map(ip => `  ${ip.padEnd(22)}${macDash(cache[ip]).padEnd(22)}dynamic`),
      ].join('\n'),
    };
  }

  if (cmd === 'route') {
    const lines = [
      '===========================================================================',
      'Interface List',
      `  2...${macDash(device.mac)} ...... Ethernet0`,
      '===========================================================================',
      '',
      'IPv4 Route Table',
      '===========================================================================',
      'Active Routes:',
      'Network Destination        Netmask          Gateway      Interface  Metric',
    ];
    if (net.ip && net.mask) {
      lines.push(`        ${networkAddress(net.ip, net.mask).padEnd(25)}${net.mask.padEnd(17)}On-link      ${net.ip.padEnd(13)}281`);
    }
    if (net.gateway) {
      lines.push(`        0.0.0.0                  0.0.0.0      ${net.gateway.padEnd(13)}${(net.ip || '').padEnd(13)}25`);
    }
    lines.push('===========================================================================', 'Persistent Routes:', '  None');
    return { output: lines.join('\n') };
  }

  if (cmd === 'nslookup') {
    if (!rest[0]) return { output: 'Usage: nslookup <name> [server]' };
    let serverIp = null;
    if (rest[1] && isValidIP(rest[1])) serverIp = rest[1];
    else {
      const server = firstDnsServer(state, device);
      if (server) serverIp = primaryIP(server);
    }
    if (!serverIp) return { output: '*** No DNS server configured.' };
    const res = dnsQuery(state, device.id, serverIp, rest[0]);
    const serverDev = state.devices.find(d => primaryIP(d) === serverIp);
    if (res.success) {
      const suffix = [
        `Server:  ${serverDev?.label || serverIp}`,
        `Address:  ${serverIp}`,
        '',
        `Name:    ${rest[0]}`,
        `Address:  ${res.answerIp}`,
      ];
      return { output: suffix.join('\n'), meta: { pingInfo: { prefix: [], suffix, trace: res, dstIP: res.answerIp } } };
    }
    const suffix = [`Server:  ${serverDev?.label || serverIp}`, `Address:  ${serverIp}`, '', `*** ${serverIp} can't find ${rest[0]}: Non-existent domain`];
    return { output: suffix.join('\n'), meta: { pingInfo: { prefix: [], suffix, trace: res, dstIP: serverIp } } };
  }

  if (cmd === 'telnet') {
    if (!rest[0]) return { output: 'Usage: telnet <host> [port]' };
    const resolved = resolveHost(state, device, rest[0]);
    if (!resolved?.ip) return { output: `Could not resolve ${rest[0]}` };
    const port = parseInt(rest[1], 10) || 23;
    const trace = tcpConnect(state, device.id, resolved.ip, port);
    const merged = mergeTraces(resolved.dnsTrace, trace);
    const suffix = trace.success
      ? ['[Connected]', "Escape character is 'Ctrl-]'."]
      : [`Connection failed: ${trace.reason}`];
    return {
      output: [`Connecting to ${rest[0]} [${resolved.ip}]...`, ...suffix].join('\n'),
      meta: { pingInfo: { prefix: [`Connecting to ${rest[0]} [${resolved.ip}]...`], suffix, trace: merged, dstIP: resolved.ip } },
    };
  }

  if (cmd === 'ntpdate' || cmd === 'w32tm') {
    let target = rest.find(t => isValidIP(t)) || null;
    if (!target) {
      if (net.ntpServer) target = net.ntpServer;
      else {
        const cand = state.devices.find(d => (d.type === 'server' && d.ntp?.enabled !== false) || d.ntpMaster);
        if (cand) target = primaryIP(cand);
      }
    }
    if (!target) return { output: 'No NTP server configured.' };
    const res = ntpSync(state, device.id, target);
    const suffix = res.success
      ? [`NTP sync OK: ${target} (stratum ${res.stratum})`, `Server time: ${res.serverTime}`]
      : [`NTP sync failed: ${res.reason}`];
    return {
      output: suffix.join('\n'),
      meta: { pingInfo: { prefix: [], suffix, trace: res, dstIP: target } },
    };
  }

  if (cmd === 'netstat') {
    return {
      output: [
        'Active Connections',
        '',
        '  Proto  Local Address          Foreign Address        State',
        '  (no active connections)',
      ].join('\n'),
    };
  }

  return { output: `'${tokens[0]}' is not recognized as an internal or external command,\noperable program or batch file.` };
}
