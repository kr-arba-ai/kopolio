// Kopolio NetOS CLI 엔진 (User EXEC / Privileged / Global / Interface / Router / Line)
// 네트워크 장비 CLI 문법을 그대로 입력받아 시뮬레이션한다:
//  enable, configure terminal, hostname, interface, ip address, no shutdown,
//  ip route, router rip/osps, show ..., copy running-config startup-config, ping, traceroute

import {
  isValidIP, isValidMask, networkAddress, maskToPrefix, formatPrefix, intToIP, ipToInt, sameSubnet, ipInWildcard,
} from './ip.js';
import {
  getDevice, getInterface, getSwitchPort, resolveSwitchPort, linksOfDevice, linkStatus, primaryIP, ownerOfIP,
  neighborViaLink, resolveRouterInterface,
} from './topology.js';
import {
  computeRoutingTable, lookupRoute, pingTrace, tracerouteTrace, buildPingResultLines,
  tcpConnect, ospfAreaForInterface, l3InterfaceList, findL3Interface, ntpSync, clockNowFor,
} from './engine.js';
import { parseMacKey, computeStpState } from './sim/devices/switch.js';

export function createSession(device) {
  if (device && !device._defaultHostname) device._defaultHostname = device.hostname;
  return { mode: 'user', ifaceName: null, proto: null, pid: null, history: [], lineRange: null, pending: null };
}

const MODE_SUFFIX = {
  user: '>', priv: '#', global: '(config)#', iface: '(config-if)#',
  rip: '(config-router)#', ospf: '(config-router)#', eigrp: '(config-router)#', bgp: '(config-router)#',
  line: '(config-line)#', 'acl-std': '(config-std-nacl)#', 'acl-ext': '(config-ext-nacl)#', vlan: '(config-vlan)#',
};

// 확장 ping 인터랙티브 질문 시퀀스 (실제 장비 CLI와 동일 문구)
export const PING_PROMPTS = [
  { key: 'protocol', text: 'Protocol [ip]: ', def: 'ip' },
  { key: 'target', text: 'Target IP address: ', def: null },
  { key: 'count', text: 'Repeat count [5]: ', def: '5' },
  { key: 'size', text: 'Datagram size [100]: ', def: '100' },
  { key: 'timeout', text: 'Timeout in seconds [2]: ', def: '2' },
  { key: 'ttl', text: 'Extended commands [n]: ', def: 'n' },
];

export function promptFor(device, session) {
  if (session.pending?.type === 'ping') return PING_PROMPTS[session.pending.step]?.text || '';
  if (session.pending?.type === 'reload' || session.pending?.type === 'erase') return '[confirm]';
  return `${device.hostname}${MODE_SUFFIX[session.mode] || '>'}`;
}

function invalidMsg(raw, token, prompt) {
  const idx = token ? Math.max(0, raw.toLowerCase().indexOf(String(token).toLowerCase())) : 0;
  const marker = ' '.repeat((prompt ? prompt.length : 0) + idx) + '^';
  return `${marker}\n% Invalid input detected at '^' marker.`;
}

function ifaceAliases(iface) {
  const nums = iface.name.replace(/^.*?(\d+\/\d+)$/, '$1'); // 0/0
  const noDash = iface.name.toLowerCase().replace(/-/g, '');
  const firstLetter = noDash[0];
  return [noDash, iface.short.toLowerCase(), `${iface.typePrefix}${nums}`, `${firstLetter}${nums}`];
}

export function resolveInterface(device, token) {
  return resolveRouterInterface(device, token);
}

// 키워드 단축 해석: 고유 접두사면 ok, 여럿이면 ambiguous, 없으면 invalid
export function resolveKeyword(token, candidates) {
  if (!token) return { status: 'incomplete' };
  const t = String(token).toLowerCase();
  const matches = (candidates || []).filter(c => String(c).toLowerCase().startsWith(t));
  if (matches.length === 1) return { status: 'ok', value: matches[0] };
  if (matches.length > 1) return { status: 'ambiguous', matches };
  return { status: 'invalid' };
}

function ambiguousMsg(token) {
  return `% Ambiguous command:  "${token}"`;
}

// 'no <키워드>'의 두 번째 토큰 약어 정규화 (no sh → shutdown, no sw → switchport 등)
// lower 배열을 제자리에서 정규화하고 {second, ambiguous} 반환
function normalizeNoSecond(device, session, lower) {
  const token = lower[1];
  if (!token) return { second: token, ambiguous: false };
  let cands;
  if (session.mode === 'iface') {
    cands = (device.type === 'router')
      ? ['bandwidth', 'description', 'duplex', 'ip', 'mtu', 'shutdown', 'speed']
      : ['channel-group', 'description', 'duplex', 'ip', 'mtu', 'shutdown', 'spanning-tree', 'speed', 'switchport'];
  } else if (['rip', 'ospf', 'eigrp', 'bgp'].includes(session.mode)) {
    cands = ['auto-summary', 'default-information', 'log-adjacency-changes', 'network', 'passive-interface', 'redistribute', 'router-id'];
  } else if (session.mode === 'line') {
    cands = ['login', 'password', 'transport'];
  } else {
    cands = ['access-list', 'banner', 'classless', 'default-gateway', 'domain-lookup', 'enable', 'host', 'hostname', 'ip', 'line', 'logging', 'mac', 'name-server', 'ntp', 'route', 'router', 'running-config', 'spanning-tree', 'username', 'vlan'];
  }
  const r = resolveKeyword(token, cands);
  if (r.status === 'ambiguous') return { second: token, ambiguous: true };
  if (r.status === 'ok') lower[1] = r.value;
  if (lower[1] === 'ip' && lower[2]) {
    const r2 = resolveKeyword(lower[2], ['access-group', 'address', 'classless', 'default-gateway', 'domain-lookup', 'helper-address', 'host', 'nat', 'name-server', 'ospf', 'route']);
    if (r2.status === 'ok') lower[2] = r2.value;
  }
  return { second: lower[1], ambiguous: false };
}

function formatKeywordHelp(list) {
  const width = Math.max(12, ...list.map(k => k.name.length)) + 2;
  return list.map(k => `  ${k.name.padEnd(width)}${k.desc || ''}`).join('\n');
}

function snapshotConfig(device) {
  return JSON.parse(JSON.stringify({
    hostname: device.hostname,
    interfaces: device.interfaces.map(i => {
      const copy = { ...i };
      delete copy.linkId;
      return copy;
    }),
    staticRoutes: device.staticRoutes || [],
    rip: device.rip,
    ospf: device.ospf,
    eigrp: device.eigrp,
    bgp: device.bgp,
    acls: device.acls || [],
    ipHosts: device.ipHosts || [],
    natRules: device.natRules || [],
    domainLookup: device.domainLookup,
    classless: device.classless,
    usernames: device.usernames || [],
    enableSecret: device.enableSecret || '',
    bannerMotd: device.bannerMotd || '',
    debug: device.debug || [],
    ntpServers: device.ntpServers || [],
    ntpMaster: device.ntpMaster || 0,
    lineVty: device.lineVty || null,
  }));
}

export function applyStartupSnapshot(device, snap) {
  if (!snap) return false;
  device.hostname = snap.hostname;
  device.label = snap.hostname;
  for (const si of snap.interfaces || []) {
    const iface = device.interfaces.find(i => i.name === si.name);
    if (!iface) continue;
    for (const k of ['ip', 'mask', 'shutdown', 'description', 'bandwidth', 'duplex', 'speed', 'mtu', 'ospf', 'aclIn', 'aclOut', 'natRole']) {
      if (si[k] !== undefined) iface[k] = si[k];
    }
  }
  device.staticRoutes = JSON.parse(JSON.stringify(snap.staticRoutes || []));
  if (snap.rip) device.rip = JSON.parse(JSON.stringify(snap.rip));
  if (snap.ospf) device.ospf = JSON.parse(JSON.stringify(snap.ospf));
  if (snap.eigrp) device.eigrp = JSON.parse(JSON.stringify(snap.eigrp));
  if (snap.bgp) device.bgp = JSON.parse(JSON.stringify(snap.bgp));
  device.acls = JSON.parse(JSON.stringify(snap.acls || []));
  device.ipHosts = JSON.parse(JSON.stringify(snap.ipHosts || []));
  device.natRules = JSON.parse(JSON.stringify(snap.natRules || []));
  device.domainLookup = snap.domainLookup !== false;
  device.classless = snap.classless !== false;
  device.usernames = JSON.parse(JSON.stringify(snap.usernames || []));
  device.enableSecret = snap.enableSecret || '';
  device.bannerMotd = snap.bannerMotd || '';
  device.debug = snap.debug || [];
  device.ntpServers = snap.ntpServers || [];
  device.ntpMaster = snap.ntpMaster || 0;
  device.lineVty = snap.lineVty || null;
  return true;
}

export function formatAclEndpoint(spec) {
  if (!spec) return '';
  if (spec.kind === 'any') return 'any';
  if (spec.kind === 'host') return `host ${spec.ip}`;
  return `${spec.network} ${spec.wildcard}`;
}

export function formatAclRule(rule) {
  if (rule.action === 'remark') return `remark ${rule.remark || ''}`;
  let s = rule.action;
  if (rule.protocol) s += ` ${rule.protocol}`;
  if (rule.src) s += ` ${formatAclEndpoint(rule.src)}`;
  if (rule.dst) s += ` ${formatAclEndpoint(rule.dst)}`;
  if (rule.dstPort) {
    s += rule.dstPort.start === rule.dstPort.end ? ` eq ${rule.dstPort.start}` : ` range ${rule.dstPort.start} ${rule.dstPort.end}`;
  }
  return s;
}

export function saveStartupConfig(device) {
  device.startup = snapshotConfig(device);
}

export function renderRunningConfig(device, cfgOverride) {
  const cfg = cfgOverride || snapshotConfig(device);
  const lines = ['!', `hostname ${cfg.hostname}`, '!'];
  if (cfg.enableSecret) lines.push(`enable secret ${cfg.enableSecret}`);
  for (const u of cfg.usernames || []) lines.push(`username ${u.name}${u.privilege ? ` privilege ${u.privilege}` : ''} password ${u.password}`);
  if (cfg.domainLookup === false) lines.push('no ip domain-lookup');
  if (cfg.classless === false) lines.push('no ip classless');
  if (cfg.bannerMotd) {
    lines.push('banner motd #');
    for (const bl of String(cfg.bannerMotd).split('\n')) lines.push(bl);
    lines.push('#');
  }
  for (const h of cfg.ipHosts || []) lines.push(`ip host ${h.name} ${h.ip}`);
  for (const nip of cfg.ntpServers || []) lines.push(`ntp server ${nip}`);
  if (cfg.ntpMaster) lines.push(`ntp master ${cfg.ntpMaster}`);
  lines.push('!');
  for (const iface of cfg.interfaces) {
    lines.push(`interface ${iface.name}`);
    if (iface.description) lines.push(` description ${iface.description}`);
    if (iface.ip && iface.mask) lines.push(` ip address ${iface.ip} ${iface.mask}`);
    if (iface.duplex) lines.push(` duplex ${iface.duplex}`);
    if (iface.speed) lines.push(` speed ${iface.speed}`);
    if (iface.mtu) lines.push(` mtu ${iface.mtu}`);
    if (iface.ospf) lines.push(` ip ospf ${iface.ospf.pid || 1} area ${iface.ospf.area}`);
    if (iface.aclIn) lines.push(` ip access-group ${iface.aclIn} in`);
    if (iface.aclOut) lines.push(` ip access-group ${iface.aclOut} out`);
    if (iface.natRole === 'inside') lines.push(' ip nat inside');
    if (iface.natRole === 'outside') lines.push(' ip nat outside');
    if (iface.bandwidth && iface.bandwidth !== 1000000) lines.push(` bandwidth ${iface.bandwidth}`);
    lines.push(iface.shutdown ? ' shutdown' : ' no shutdown');
    lines.push('!');
  }
  for (const acl of cfg.acls || []) {
    if (acl.id !== null && acl.id !== undefined) {
      for (const r of acl.rules || []) lines.push(`access-list ${acl.id} ${formatAclRule(r)}`);
    } else {
      lines.push(`ip access-list ${acl.type} ${acl.name}`);
      for (const r of acl.rules || []) lines.push(` ${formatAclRule(r)}`);
      lines.push('!');
    }
  }
  for (const s of cfg.staticRoutes || []) {
    const target = s.ifaceName || s.nextHop;
    const base = `ip route ${s.network} ${s.mask} ${target}`;
    lines.push(s.ad && s.ad !== 1 ? `${base} ${s.ad}` : base);
  }
  if (cfg.rip?.enabled) {
    lines.push('router rip');
    if (cfg.rip.version && cfg.rip.version !== 2) lines.push(` version ${cfg.rip.version}`);
    else if (cfg.rip.version === 2) lines.push(' version 2');
    for (const n of cfg.rip.networks || []) lines.push(` network ${n}`);
    for (const p of cfg.rip.passiveInterfaces || []) lines.push(` passive-interface ${p}`);
    if (cfg.rip.redistributeStatic) lines.push(' redistribute static');
    if (cfg.rip.defaultInformation) lines.push(' default-information originate');
    if (cfg.rip.timers) lines.push(` timers basic ${cfg.rip.timers.join(' ')}`);
    if (cfg.rip.autoSummary === false) lines.push(' no auto-summary');
    lines.push('!');
  }
  if (cfg.ospf?.enabled) {
    lines.push(`router ospf ${cfg.ospf.pid || 1}`);
    if (cfg.ospf.routerId) lines.push(` router-id ${cfg.ospf.routerId}`);
    for (const n of cfg.ospf.networks || []) lines.push(` network ${n.network} ${n.wildcard} area ${n.area}`);
    for (const p of cfg.ospf.passiveInterfaces || []) lines.push(` passive-interface ${p}`);
    if (cfg.ospf.redistributeStatic) lines.push(' redistribute static');
    if (cfg.ospf.defaultInformation) lines.push(' default-information originate');
    if (cfg.ospf.logAdjacency) lines.push(' log-adjacency-changes');
    lines.push('!');
  }
  if (cfg.eigrp?.enabled) {
    lines.push(`router eigrp ${cfg.eigrp.as || 100}`);
    for (const n of cfg.eigrp.networks || []) lines.push(` network ${n.network} ${n.wildcard}`);
    for (const p of cfg.eigrp.passiveInterfaces || []) lines.push(` passive-interface ${p}`);
    if (cfg.eigrp.redistributeStatic) lines.push(' redistribute static');
    if (cfg.eigrp.defaultInformation) lines.push(' default-information originate');
    lines.push('!');
  }
  if (cfg.bgp?.enabled) {
    lines.push(`router bgp ${cfg.bgp.as || 65001}`);
    for (const nb of cfg.bgp.neighbors || []) lines.push(` neighbor ${nb.ip} remote-as ${nb.remoteAs}`);
    for (const n of cfg.bgp.networks || []) lines.push(` network ${n.network} mask ${n.mask}`);
    if (cfg.bgp.redistributeStatic) lines.push(' redistribute static');
    lines.push('!');
  }
  for (const rule of cfg.natRules || []) {
    if (rule.type === 'static') lines.push(`ip nat inside source static ${rule.local} ${rule.global}`);
    else if (rule.type === 'overload') lines.push(`ip nat inside source list ${rule.list} interface ${rule.ifaceName} overload`);
  }
  lines.push('line con 0');
  if (cfg.lineVty) {
    lines.push('line vty 0 4');
    if (cfg.lineVty.password) lines.push(` password ${cfg.lineVty.password}`);
    if (cfg.lineVty.transport) lines.push(` transport input ${cfg.lineVty.transport}`);
    lines.push(' login');
  } else {
    lines.push('line vty 0 4', '!');
  }
  lines.push('end');
  return lines.join('\n');
}

function showIpRouteText(state, device, filter) {
  let table = computeRoutingTable(state, device);
  const gwLine = () => {
    const def = table.find(r => r.network === '0.0.0.0' && r.prefixLen === 0);
    if (!def) return 'Gateway of last resort is not set';
    return def.nextHop
      ? `Gateway of last resort is ${def.nextHop} to network 0.0.0.0`
      : `Gateway of last resort is ${def.ifaceName} to network 0.0.0.0`;
  };
  if (filter) {
    const typeMap = { connected: 'C', static: 'S', rip: 'R', ospf: 'O', eigrp: 'D', bgp: 'B' };
    if (typeMap[filter]) table = table.filter(r => r.type === typeMap[filter]);
    else if (isValidIP(filter)) table = table.filter(r => r.network === filter);
  }
  const lines = [
    'Codes: L - local, C - connected, S - static, R - RIP, O - OSPF, D - EIGRP, B - BGP',
    '',
    filter ? `Gateway of last resort is not set` : gwLine(),
    '',
  ];
  const sorted = [...table].sort((a, b) => {
    const d = (ipToInt(a.network) || 0) - (ipToInt(b.network) || 0);
    return d !== 0 ? d : (b.prefixLen - a.prefixLen);
  });
  for (const r of sorted) {
    const iface = getInterface(device, r.ifaceName);
    const ifaceLabel = iface ? iface.name : r.ifaceName;
    if (r.type === 'C') lines.push(`C     ${formatPrefix(r.network, r.mask)} is directly connected, ${ifaceLabel}`);
    else if (r.type === 'L') lines.push(`L     ${formatPrefix(r.network, r.mask)} is directly connected, ${ifaceLabel}`);
    else if (r.nextHop) lines.push(`${r.type}     ${formatPrefix(r.network, r.mask)} [${r.ad}/${r.metric}] via ${r.nextHop}${ifaceLabel ? `, ${ifaceLabel}` : ''}`);
    else lines.push(`${r.type}     ${formatPrefix(r.network, r.mask)} [${r.ad}/${r.metric}] via ${ifaceLabel}`);
  }
  return lines.join('\n');
}

function ifaceLineProtocol(state, device, iface) {
  if (iface.shutdown) return { status: 'administratively down', protocol: 'down' };
  if (!iface.linkId) return { status: 'up', protocol: 'down' };
  const link = state.links.find(l => l.id === iface.linkId);
  if (!link) return { status: 'up', protocol: 'down' };
  return linkStatus(state, link).up ? { status: 'up', protocol: 'up' } : { status: 'up', protocol: 'down' };
}

function showIpInterfaceBrief(state, device, onlyName) {
  const header = `${'Interface'.padEnd(23)}${'IP-Address'.padEnd(16)}${'OK?'.padEnd(5)}${'Method'.padEnd(8)}${'Status'.padEnd(22)}Protocol`;
  const lines = [header];
  for (const iface of device.interfaces) {
    if (onlyName) {
      const r = resolveInterface(device, onlyName);
      if (r && r.name !== iface.name) continue;
    }
    const { status, protocol } = ifaceLineProtocol(state, device, iface);
    const ip = iface.ip || 'unassigned';
    const method = iface.ip ? 'manual' : 'unset';
    lines.push(`${iface.name.padEnd(23)}${ip.padEnd(16)}${'YES'.padEnd(5)}${method.padEnd(8)}${status.padEnd(22)}${protocol}`);
  }
  return lines.join('\n');
}

function showInterfacesText(state, device, onlyToken) {
  const lines = [];
  const only = onlyToken ? resolveInterface(device, onlyToken) : null;
  device.interfaces.forEach((iface, idx) => {
    if (only && only.name !== iface.name) return;
    const { status, protocol } = ifaceLineProtocol(state, device, iface);
    const mac = device.mac.replace(/:$/, '');
    lines.push(`${iface.name} is ${status}, line protocol is ${protocol}`);
    if (iface.description) lines.push(`  Description: ${iface.description}`);
    lines.push(`  Hardware is Gigabit Ethernet, address is ${mac} (bia ${mac})`);
    if (iface.duplex || iface.speed) lines.push(`  ${iface.duplex ? `${iface.duplex[0].toUpperCase()}${iface.duplex.slice(1)}-duplex` : ''}${iface.duplex && iface.speed ? ', ' : ''}${iface.speed ? `${iface.speed}Mbps` : ''}, media type is RJ45`);
    if (iface.ip) lines.push(`  Internet address is ${iface.ip}/${maskToPrefix(iface.mask)}`);
    lines.push(`  MTU ${iface.mtu || 1500} bytes, BW ${iface.bandwidth} Kbit/sec, DLY 10 usec,`);
    if (iface.aclIn) lines.push(`  Inbound access list is ${iface.aclIn}`);
    if (iface.aclOut) lines.push(`  Outbound access list is ${iface.aclOut}`);
    if (iface.natRole) lines.push(`  NAT ${iface.natRole}`);
    lines.push('  reliability 255/255, txload 1/255, rxload 1/255');
    lines.push('!');
  });
  return lines.join('\n');
}

function showArpText(state, device) {
  const lines = ['Protocol  Address          Age (min)  Hardware Addr   Type  Interface'];
  const cache = device.arpCache || {};
  const ips = Object.keys(cache).sort((a, b) => (ipToInt(a) || 0) - (ipToInt(b) || 0));
  for (const ip of ips) {
    const iface = device.interfaces.find(i => i.ip && networkAddress(ip, i.mask) === networkAddress(i.ip, i.mask)) || device.interfaces.find(i => i.ip);
    lines.push(`Internet  ${ip.padEnd(17)}0          ${String(cache[ip]).padEnd(16)}ARPA  ${iface ? iface.short : '-'}`);
  }
  return lines.join('\n');
}

export function ospfRouterIdOf(router) {
  if (router.ospf?.routerId) return router.ospf.routerId;
  const ips = router.interfaces.filter(i => !i.shutdown && i.ip).map(i => i.ip).sort((a, b) => (ipToInt(a) || 0) - (ipToInt(b) || 0));
  return ips[0] || '0.0.0.0';
}

function showIpProtocolsText(state, device) {
  const lines = [];
  if (device.rip?.enabled) {
    lines.push('Routing Protocol is "rip"');
    lines.push(`  Outgoing update filter list on all interfaces is not set`);
    lines.push(`  Incoming update filter list on all interfaces is not set`);
    lines.push(`  Redistributing: ${device.rip.redistributeStatic ? 'static' : ''}`);
    lines.push(`  Default redistribution: none`);
    lines.push(`  Routing for Networks:`);
    for (const n of device.rip.networks || []) lines.push(`    ${n}`);
    if ((device.rip.passiveInterfaces || []).length) lines.push(`  Passive Interface(s): ${device.rip.passiveInterfaces.join(', ')}`);
    lines.push(`  Routing Information Sources:`);
    const table = computeRoutingTable(state, device);
    for (const r of table.filter(x => x.type === 'R')) lines.push(`    Gateway         Distance      Last Update           Distance`);
    lines.push('');
  }
  if (device.ospf?.enabled) {
    lines.push(`Routing Protocol is "ospf ${device.ospf.pid || 1}"`);
    lines.push(`  Router ID ${ospfRouterIdOf(device)}`);
    lines.push(`  Number of areas in this router is ${new Set((device.ospf.networks || []).map(n => n.area)).size || 1}`);
    lines.push(`  Area BACKBONE(0)`);
    lines.push(`    Number of interfaces in this area is ${l3InterfaceList(device).filter(i => ospfAreaForInterface(device, i) !== null).length}`);
    if ((device.ospf.passiveInterfaces || []).length) lines.push(`  Passive Interface(s): ${device.ospf.passiveInterfaces.join(', ')}`);
    lines.push('');
  }
  if (device.eigrp?.enabled) {
    lines.push(`Routing Protocol is "eigrp ${device.eigrp.as || 100}"`);
    lines.push('  Metric weight K1=1, K2=0, K3=1, K4=0, K5=0');
    for (const n of device.eigrp.networks || []) lines.push(`    ${n.network} ${n.wildcard}`);
    lines.push('');
  }
  if (device.bgp?.enabled) {
    lines.push(`Routing Protocol is "bgp ${device.bgp.as || 65001}"`);
    for (const nb of device.bgp.neighbors || []) lines.push(`  Neighbor ${nb.ip} (remote AS ${nb.remoteAs})`);
    lines.push('');
  }
  if (!device.rip?.enabled && !device.ospf?.enabled && !device.eigrp?.enabled && !device.bgp?.enabled) {
    lines.push('Dynamic routing protocol is not enabled (static/connected only)');
  }
  return lines.join('\n');
}

function showOspfText(state, device) {
  if (!device.ospf?.enabled) return '% OSPF is not enabled on this router';
  const table = computeRoutingTable(state, device);
  const areas = [...new Set((device.ospf.networks || []).map(n => n.area))];
  const lines = [
    `Routing Process "ospf ${device.ospf.pid || 1}" with ID ${ospfRouterIdOf(device)}`,
    `Number of areas in this router is ${areas.length || 1}`,
  ];
  for (const a of areas.length ? areas : [0]) {
    const ifaces = l3InterfaceList(device).filter(i => Number(ospfAreaForInterface(device, i)) === Number(a));
    lines.push(`Area ${a}`, `    Number of interfaces in this area is ${ifaces.length}`);
  }
  lines.push(`  ${table.filter(r => r.type === 'O').length} OSPF routes in RIB`);
  return lines.join('\n');
}

function directRouterNeighbors(state, device, proto) {
  const out = [];
  for (const link of state.links) {
    const isA = link.a.deviceId === device.id;
    const otherId = isA ? link.b.deviceId : link.a.deviceId;
    const myEp = isA ? link.a : link.b;
    const otherEp = isA ? link.b : link.a;
    const other = getDevice(state, otherId);
    if (!other || other.type !== 'router') continue;
    const myIface = getInterface(device, myEp.ifaceName);
    const otherIface = getInterface(other, otherEp.ifaceName);
    if (!myIface || !otherIface || myIface.shutdown || otherIface.shutdown) continue;
    out.push({ other, myIface, otherIface, link });
  }
  return out;
}

function showOspfNeighborsText(state, device) {
  if (!device.ospf?.enabled) return '% OSPF is not enabled on this router';
  const lines = ['Neighbor ID     Pri   State           Dead Time   Address         Interface'];
  for (const n of directRouterNeighbors(state, device)) {
    const myArea = ospfAreaForInterface(device, n.myIface);
    const otherArea = ospfAreaForInterface(n.other, n.otherIface);
    if (myArea === null || otherArea === null || Number(myArea) !== Number(otherArea)) continue;
    if ((device.ospf.passiveInterfaces || []).includes(n.myIface.name)) continue;
    lines.push(`${ospfRouterIdOf(n.other).padEnd(16)}1     FULL/-          00:00:38   ${n.otherIface.ip.padEnd(16)}${n.myIface.short}`);
  }
  return lines.join('\n');
}

function showEigrpNeighborsText(state, device) {
  if (!device.eigrp?.enabled) return '% EIGRP is not enabled on this router';
  const lines = ['H  Address               Interface            Hold Uptime   SRTT   RTO  Q  Seq', '                                     (sec)'];
  let idx = 0;
  for (const n of directRouterNeighbors(state, device)) {
    if (!n.other.eigrp?.enabled || Number(n.other.eigrp.as) !== Number(device.eigrp.as)) continue;
    lines.push(`${idx++}  ${n.otherIface.ip.padEnd(22)}${n.myIface.short.padEnd(21)}00:00:30   1000   5000 0  1`);
  }
  return lines.join('\n');
}

function showRipDatabaseText(state, device) {
  if (!device.rip?.enabled) return '% RIP is not enabled on this router';
  const table = computeRoutingTable(state, device).filter(r => r.type === 'R');
  if (!table.length) return '(RIP database is empty)';
  return table.map(r => `${r.network}/${r.prefixLen} via ${r.nextHop} metric ${r.metric}`).join('\n');
}

function showBgpText(state, device) {
  if (!device.bgp?.enabled) return '% BGP is not enabled on this router';
  const table = computeRoutingTable(state, device).filter(r => r.type === 'B');
  const lines = [
    `BGP table version is 1, local router ID is ${ospfRouterIdOf(device)}`,
    `Status codes: s suppressed, d damped, h history, * valid, > best, i - internal`,
  ];
  for (const r of table) lines.push(`*>${r.network}/${r.prefixLen} via ${r.nextHop}`);
  for (const nb of device.bgp.neighbors || []) lines.push(`Neighbor ${nb.ip} remote-as ${nb.remoteAs} state Established`);
  return lines.join('\n');
}

function showAccessListsText(device) {
  if (!device.acls?.length) return '(no access lists configured)';
  const lines = [];
  for (const acl of device.acls) {
    lines.push(acl.id != null ? `Standard/Extended IP access list ${acl.id}` : `${acl.type === 'standard' ? 'Standard' : 'Extended'} IP access list ${acl.name}`);
    (acl.rules || []).forEach((r, i) => lines.push(`    ${10 * (i + 1)} ${formatAclRule(r)} (${r.matches || 0} matches)`));
  }
  return lines.join('\n');
}

function showNatTranslationsText(device) {
  const lines = ['Pro  Inside source        Inside global      Outside source       Outside global'];
  for (const tr of device._natTranslations || []) {
    const proto = tr.protocol === 'ICMP' ? 'icmp' : tr.protocol.toLowerCase();
    lines.push(`${proto.padEnd(5)}${`${tr.localIp}${tr.localPort ? `:${tr.localPort}` : ''}`.padEnd(21)}${`${tr.globalIp}${tr.globalPort ? `:${tr.globalPort}` : ''}`.padEnd(21)}${String(tr.remoteIp || '').padEnd(21)}${`${tr.globalIp}${tr.globalPort ? `:${tr.globalPort}` : ''}`}`);
  }
  return lines.join('\n');
}

function showCdpText(state, device, detail) {
  const entries = [];
  for (const link of state.links) {
    const mine = link.a.deviceId === device.id ? link.a : link.b;
    const theirs = mine === link.a ? link.b : link.a;
    if (theirs.deviceId === device.id && mine.deviceId !== device.id) continue;
    const other = getDevice(state, theirs.deviceId);
    if (!other || (other.type !== 'router' && other.type !== 'switch' && other.type !== 'l3switch')) continue;
    const myIface = device.type === 'router' ? getInterface(device, mine.ifaceName) : null;
    entries.push({ other, theirs, myShort: myIface ? myIface.short : mine.ifaceName });
  }
  if (!entries.length) return '% CDP neighbors: none';
  if (detail) {
    return entries.map(e =>
      `Device ID: ${e.other.hostname}\nEntry address(es): \n  IP address: ${primaryIP(e.other) || 'N/A'}\nPlatform: Kopolio ${e.other.model},  Capabilities: ${e.other.type === 'router' ? 'Router' : 'Switch'}\nInterface: ${e.myShort},  Port ID (outgoing port): ${e.theirs.ifaceName.replace('GigabitEthernet', 'GigabitEthernet').replace('FastEthernet', 'FastEthernet')}`).join('\n------------------------------\n');
  }
  const lines = ['Capability Codes: R - Router, T - Trans Bridge, B - Source Route Bridge', '                  S - Switch, H - Host, I - IGMP, r - Repeater, P - Phone'];
  for (const e of entries) {
    lines.push(`${e.other.hostname.padEnd(18)}${e.other.model.padEnd(12)}${e.myShort.padEnd(20)}Gig ${e.theirs.ifaceName}  1 ${e.other.type === 'router' ? 'R' : 'S'}`);
  }
  return lines.join('\n');
}

// ---------------- 컨텍스트 후보 (? 도움말 / Tab 완성 공용) ----------------
const K = (name, desc = '', placeholder = false) => ({ name, desc, placeholder });

function switchModeCandidates(mode) {
  switch (mode) {
    case 'user': return [K('enable', 'Turn on privileged commands'), K('exit', 'Exit from the EXEC'), K('logout', 'Exit from the EXEC'), K('ping', 'Send echo messages'), K('show', 'Show running system information')];
    case 'priv': return [K('clear', 'Reset functions'), K('configure', 'Enter configuration mode'), K('copy', 'Copy from one file to another'), K('disable', 'Turn off privileged commands'), K('enable', 'Turn on privileged commands'), K('erase', 'Erase a filesystem'), K('exit', 'Exit from the EXEC'), K('logout', 'Exit from the EXEC'), K('ping', 'Send echo messages'), K('reload', 'Halt and perform a cold restart'), K('show', 'Show running system information'), K('terminal', 'Terminal control'), K('write', 'Write to non-volatile memory')];
    case 'global': return [K('hostname', 'Set system network name'), K('interface', 'Select an interface to configure'), K('ip', 'IP configuration'), K('mac', 'MAC address-table configuration'), K('no', 'Negate a command or set its defaults'), K('spanning-tree', 'Spanning Tree configuration'), K('vlan', 'Configure a VLAN')];
    case 'iface': return [K('description', 'Interface specific description'), K('duplex', 'Configure duplex operation'), K('channel-group', 'EtherChannel configuration'), K('exit', 'Exit from interface configuration mode'), K('mtu', 'Set MTU'), K('no', 'Negate a command or set its defaults'), K('shutdown', 'Shutdown the selected interface'), K('speed', 'Configure speed operation'), K('spanning-tree', 'Spanning Tree configuration'), K('switchport', 'Set the switchport configuration')];
    case 'vlan': return [K('exit', 'Exit from VLAN configuration mode'), K('name', 'Set the VLAN name'), K('no', 'Negate a command or set its defaults'), K('state', 'Set the VLAN state')];
    default: return switchModeCandidates('user');
  }
}

function l3ModeCandidates(mode) {
  switch (mode) {
    case 'user': return [K('enable', 'Turn on privileged commands'), K('exit', 'Exit from the EXEC'), K('logout', 'Exit from the EXEC'), K('ping', 'Send echo messages'), K('show', 'Show running system information'), K('traceroute', 'Trace route to destination')];
    case 'priv': return [K('clear', 'Reset functions'), K('configure', 'Enter configuration mode'), K('copy', 'Copy from one file to another'), K('debug', 'Debugging functions'), K('disable', 'Turn off privileged commands'), K('enable', 'Turn on privileged commands'), K('erase', 'Erase a filesystem'), K('exit', 'Exit from the EXEC'), K('logout', 'Exit from the EXEC'), K('ping', 'Send echo messages'), K('reload', 'Halt and perform a cold restart'), K('show', 'Show running system information'), K('terminal', 'Terminal control'), K('traceroute', 'Trace route to destination'), K('write', 'Write to non-volatile memory')];
    case 'global': return [K('access-list', 'Add an access list entry'), K('banner', 'Define a login banner'), K('enable', 'Modify enable password parameters'), K('hostname', 'Set system network name'), K('interface', 'Select an interface to configure'), K('ip', 'IP configuration'), K('line', 'Configure a terminal line'), K('mac', 'MAC address-table configuration'), K('no', 'Negate a command or set its defaults'), K('router', 'Enable a routing process'), K('spanning-tree', 'Spanning Tree configuration'), K('username', 'Establish a username'), K('vlan', 'Configure a VLAN')];
    case 'iface': return [K('channel-group', 'EtherChannel configuration'), K('description', 'Interface specific description'), K('duplex', 'Configure duplex operation'), K('exit', 'Exit from interface configuration mode'), K('ip', 'Interface Internet Protocol'), K('mtu', 'Set MTU'), K('no', 'Negate a command or set its defaults'), K('shutdown', 'Shutdown the selected interface'), K('spanning-tree', 'Spanning Tree configuration'), K('speed', 'Configure speed operation'), K('switchport', 'Set the switchport configuration')];
    case 'vlan': return [K('exit', 'Exit from VLAN configuration mode'), K('name', 'Set the VLAN name'), K('no', 'Negate a command or set its defaults'), K('state', 'Set the VLAN state')];
    case 'rip': return modeCandidatesRouter('rip');
    case 'ospf': return modeCandidatesRouter('ospf');
    case 'eigrp': return modeCandidatesRouter('eigrp');
    case 'bgp': return modeCandidatesRouter('bgp');
    case 'line': return modeCandidatesRouter('line');
    case 'acl-std': return [K('deny', 'Specify packets to reject'), K('exit', 'Exit'), K('permit', 'Specify packets to forward'), K('remark', 'Access list entry comment')];
    case 'acl-ext': return [K('deny', 'Specify packets to reject'), K('exit', 'Exit'), K('permit', 'Specify packets to forward'), K('remark', 'Access list entry comment')];
    default: return l3ModeCandidates('user');
  }
}

function modeCandidates(mode, device) {
  if (device?.type === 'switch') return switchModeCandidates(mode);
  if (device?.type === 'l3switch') return l3ModeCandidates(mode);
  return modeCandidatesRouter(mode);
}

function modeCandidatesRouter(mode) {
  switch (mode) {
    case 'user': return [K('enable', 'Turn on privileged commands'), K('exit', 'Exit from the EXEC'), K('logout', 'Exit from the EXEC'), K('ping', 'Send echo messages'), K('show', 'Show running system information'), K('traceroute', 'Trace route to destination')];
    case 'priv': return [K('clear', 'Reset functions'), K('configure', 'Enter configuration mode'), K('copy', 'Copy from one file to another'), K('debug', 'Debugging functions'), K('disable', 'Turn off privileged commands'), K('enable', 'Turn on privileged commands'), K('erase', 'Erase a filesystem'), K('exit', 'Exit from the EXEC'), K('logout', 'Exit from the EXEC'), K('ping', 'Send echo messages'), K('reload', 'Halt and perform a cold restart'), K('show', 'Show running system information'), K('terminal', 'Terminal control'), K('traceroute', 'Trace route to destination'), K('write', 'Write to non-volatile memory')];
    case 'global': return [K('access-list', 'Add an access list entry'), K('banner', 'Define a login banner'), K('enable', 'Modify enable password parameters'), K('hostname', 'Set system network name'), K('interface', 'Select an interface to configure'), K('ip', 'IP configuration'), K('line', 'Configure a terminal line'), K('no', 'Negate a command or set its defaults'), K('router', 'Enable a routing process'), K('username', 'Establish a username')];
    case 'iface': return [K('bandwidth', 'Set bandwidth informational parameter'), K('description', 'Interface specific description'), K('duplex', 'Configure duplex operation'), K('exit', 'Exit from interface configuration mode'), K('ip', 'Interface Internet Protocol'), K('mtu', 'Set the interface Maximum Transmission Unit'), K('no', 'Negate a command or set its defaults'), K('shutdown', 'Shutdown the selected interface'), K('speed', 'Configure speed operation')];
    case 'rip': return [K('auto-summary', 'Enable automatic network number summarization'), K('default-information', 'Control distribution of default information'), K('exit', 'Exit from router configuration mode'), K('neighbor', 'Specify a neighboring router'), K('network', 'Enable routing on an IP network'), K('no', 'Negate a command or set its defaults'), K('passive-interface', 'Suppress routing updates on an interface'), K('redistribute', 'Redistribute information from another routing protocol'), K('timers', 'Adjust routing protocol timers'), K('version', 'Set routing protocol version')];
    case 'ospf': return [K('area', 'Configure OSPF area parameters'), K('auto-cost', 'Configure OSPF auto-cost parameter'), K('default-information', 'Control distribution of default information'), K('exit', 'Exit from router configuration mode'), K('log-adjacency-changes', 'Log state changes in OSPF adjacency'), K('max-metric', 'Configure OSPF max-metric'), K('network', 'Enable routing on an IP network'), K('no', 'Negate a command or set its defaults'), K('passive-interface', 'Suppress routing updates on an interface'), K('redistribute', 'Redistribute information from another routing protocol'), K('router-id', 'Configure a Router ID for the OSPF process')];
    case 'eigrp': return [K('default-information', 'Control distribution of default information'), K('exit', 'Exit from router configuration mode'), K('network', 'Enable routing on an IP network'), K('no', 'Negate a command or set its defaults'), K('passive-interface', 'Suppress routing updates on an interface'), K('redistribute', 'Redistribute information from another routing protocol')];
    case 'bgp': return [K('aggregate-address', 'Configure IP prefix aggregation'), K('exit', 'Exit from router configuration mode'), K('neighbor', 'Specify a BGP neighbor'), K('network', 'Specify a network to advertise via BGP'), K('no', 'Negate a command or set its defaults'), K('redistribute', 'Redistribute information from another routing protocol'), K('router-id', 'Configure a Router ID for the BGP process')];
    case 'line': return [K('exec-timeout', 'Set the EXEC timeout'), K('exit', 'Exit from line configuration mode'), K('login', 'Require logon'), K('logging', 'Control logging reset'), K('no', 'Negate a command or set its defaults'), K('password', 'Set a password for this line'), K('transport', 'Define transport protocols to use')];
    case 'acl-std': return [K('deny', 'Specify packets to reject'), K('exit', 'Exit'), K('permit', 'Specify packets to forward'), K('remark', 'Access list entry comment')];
    case 'acl-ext': return [K('deny', 'Specify packets to reject'), K('exit', 'Exit'), K('permit', 'Specify packets to forward'), K('remark', 'Access list entry comment')];
    default: return modeCandidatesRouter('user');
  }
}

const SHOW_SUBS = [
  K('access-lists', 'List access lists'), K('arp', 'ARP table'), K('cdp', 'CDP information'), K('clock', 'Display the system clock'),
  K('history', 'Display command history'), K('interfaces', 'Interface status and configuration'), K('ip', 'IP information'), K('ntp', 'NTP status'),
  K('running-config', 'Current operating configuration'), K('startup-config', 'Contents of RAM'), K('version', 'System hardware and software status'),
];
const SWITCH_SHOW_SUBS = [
  K('arp', 'ARP table'), K('history', 'Display command history'), K('interfaces', 'Interface status and configuration'), K('clock', 'Display the system clock'), K('ip', 'IP information'), K('ntp', 'NTP status'),
  K('etherchannel', 'EtherChannel information'), K('mac-address-table', 'MAC address table'), K('running-config', 'Current operating configuration'), K('spanning-tree', 'Spanning-tree information'),
  K('startup-config', 'Contents of startup configuration'), K('version', 'System hardware and software status'), K('vlan', 'VLAN status'),
];
const SHOW_IP_SUBS = [
  K('arp', 'ARP table'), K('bgp', 'BGP information'), K('eigrp', 'EIGRP information'), K('interface', 'Interface status'),
  K('nat', 'NAT information'), K('ospf', 'OSPF information'), K('protocols', 'Active routing protocol parameters'), K('rip', 'RIP information'), K('route', 'IP routing table'),
];

export function contextualCandidates(device, session, beforeRaw) {
  const b = beforeRaw.map(t => String(t).toLowerCase());
  const alias = { sh: 'show', conf: 'configure', int: 'interface', en: 'enable', wr: 'write' };
  if (b[0] && alias[b[0]]) b[0] = alias[b[0]];
  const ifaces = device.interfaces || device.ports || [];

  if (b.length === 0) return modeCandidates(session.mode, device);
  const first = b[0];

  if (first === 'show') {
    const showSubs = device.type === 'switch' ? SWITCH_SHOW_SUBS
      : device.type === 'l3switch' ? [...SHOW_SUBS, ...SWITCH_SHOW_SUBS.filter(s => !SHOW_SUBS.some(x => x.name === s.name))]
      : SHOW_SUBS;
    if (b.length === 1) return showSubs;
    const r1 = resolveKeyword(b[1], showSubs.map(s => s.name));
    if (r1.status !== 'ok') return [];
    if (r1.value === 'ip') {
      if (b.length === 2) return SHOW_IP_SUBS;
      const r2 = resolveKeyword(b[2], SHOW_IP_SUBS.map(s => s.name));
      if (r2.status !== 'ok') return [];
      if (b.length === 3) {
        if (r2.value === 'route') return [K('bgp', 'BGP routes'), K('connected', 'Connected routes'), K('eigrp', 'EIGRP routes'), K('ospf', 'OSPF routes'), K('rip', 'RIP routes'), K('static', 'Static routes'), K('summary', 'Routing table summary'), K('<A.B.C.D>', 'IP destination', true)];
        if (r2.value === 'interface') return [K('brief', 'Brief summary'), ...ifaces.map(i => K(i.short, i.name))];
        if (r2.value === 'ospf') return [K('database', 'Link state database'), K('interface', 'OSPF interface parameters'), K('neighbor', 'OSPF neighbor list')];
        if (r2.value === 'nat') return [K('statistics', 'NAT statistics'), K('translations', 'Active NAT translations')];
        if (r2.value === 'eigrp') return [K('interfaces', 'EIGRP interfaces'), K('neighbors', 'EIGRP neighbors'), K('topology', 'EIGRP topology table')];
        if (r2.value === 'rip') return [K('database', 'RIP database')];
        if (r2.value === 'bgp') return [K('neighbors', 'BGP neighbors'), K('summary', 'BGP summary')];
        return [];
      }
      if (b.length === 4 && r2.value === 'ospf') return ifaces.map(i => K(i.short, i.name));
      return [];
    }
    if (b.length === 2) {
      if (r1.value === 'interfaces') return ifaces.map(i => K(i.short, i.name));
      if (r1.value === 'cdp') return [K('neighbors', 'CDP neighbors')];
      if (r1.value === 'running-config' || r1.value === 'startup-config') return [K('interface', 'Interface configuration')];
    }
    return [];
  }

  if (first === 'router') {
    const protos = ['rip', 'ospf', 'eigrp', 'bgp'];
    if (b.length === 1) return protos.map(p => K(p, p === 'rip' ? 'RIP routing' : p === 'ospf' ? 'OSPF routing' : p === 'eigrp' ? 'EIGRP routing' : 'BGP routing'));
    const r = resolveKeyword(b[1], protos);
    if (r.status === 'ok') return modeCandidates(r.value, device);
    return [];
  }
  if (first === 'interface') {
    if (b.length === 1) return device.type === 'switch'
      ? [K('Vlan1', 'SVI'), ...ifaces.map(i => K(i.name, i.short))]
      : ifaces.map(i => K(i.name, i.short));
    return modeCandidates('iface', device);
  }
  if (first === 'line') {
    if (b.length === 1) return [K('aux', 'Auxiliary line'), K('console', 'Primary terminal line'), K('vty', 'Virtual terminal')];
    return modeCandidates('line', device);
  }
  if (first === 'ip') {
    if (device.type === 'switch') {
      if (session.mode === 'iface') {
        return session.ifaceName === 'Vlan1' && b.length === 1 ? [K('address', 'Set the IP address of an interface')] : [];
      }
      if (b.length === 1) return [K('default-gateway', 'Set the default gateway'), K('domain-lookup', 'Enable DNS hostname translation'), K('name-server', 'Set DNS server')];
      return [];
    }
    if (session.mode === 'iface') {
      if (b.length === 1) return [K('access-group', 'Access control for packets'), K('address', 'Set the IP address of an interface'), K('mtu', 'Set MTU'), K('nat', 'NAT configuration'), K('ospf', 'OSPF interface parameters')];
      const r = resolveKeyword(b[1], ['access-group', 'address', 'mtu', 'nat', 'ospf']);
      if (b.length === 2 && r.status === 'ok') {
        if (r.value === 'nat') return [K('inside', 'Inside interface'), K('outside', 'Outside interface')];
        if (r.value === 'address') return [K('<A.B.C.D>', 'IP address', true)];
      }
      return [];
    }
    // global
    if (b.length === 1) return [K('access-list', 'Create an access list'), K('classless', 'Forward using the classful network default'), K('domain-lookup', 'Enable IP Domain Name System (DNS) hostname translation'), K('host', 'Create a static host name-to-address mapping'), K('nat', 'IP NAT configuration'), K('route', 'Establish static routes')];
    const r = resolveKeyword(b[1], ['access-list', 'classless', 'domain-lookup', 'host', 'nat', 'route']);
    if (r.status !== 'ok') return [];
    if (r.value === 'access-list') return b.length === 2 ? [K('extended', 'Extended access list'), K('standard', 'Standard access list')] : [K('<name>', 'Access list name', true)];
    if (r.value === 'nat' && b.length === 2) return [K('inside', 'NAT inside configuration')];
    if (r.value === 'route' && b.length === 2) return [K('<A.B.C.D>', 'IP destination network', true)];
    return [];
  }
  if (first === 'no') {
    if (b.length === 1) {
      if (session.mode === 'iface') {
        const noDesc = {
          'bandwidth': 'Set bandwidth informational value', 'channel-group': 'EtherChannel configuration',
          'description': 'Interface specific description', 'duplex': 'Duplex mode', 'ip': 'Interface Internet Protocol',
          'mtu': 'Set MTU', 'shutdown': 'Shutdown the selected interface', 'spanning-tree': 'Spanning Tree configuration',
          'speed': 'Interface speed', 'switchport': 'Set the switchport configuration',
        };
        const names = device.type === 'router'
          ? ['bandwidth', 'description', 'duplex', 'ip', 'mtu', 'shutdown', 'speed']
          : ['channel-group', 'description', 'duplex', 'ip', 'mtu', 'shutdown', 'spanning-tree', 'speed', 'switchport'];
        return names.map(n => K(n, noDesc[n] || ''));
      }
      if (['rip', 'ospf', 'eigrp', 'bgp'].includes(session.mode)) return ['auto-summary', 'default-information', 'log-adjacency-changes', 'network', 'passive-interface', 'redistribute', 'router-id'].map(n => K(n));
      if (session.mode === 'line') return ['login', 'password', 'transport'].map(n => K(n));
      return ['banner', 'enable', 'hostname', 'ip', 'router', 'username'].map(n => K(n));
    }
    return [];
  }
  if (first === 'configure') return b.length === 1 ? [K('terminal', 'Terminal configuration')] : [];
  if (first === 'terminal') return b.length === 1 ? [K('length', 'Set number of lines on screen')] : [];
  if (first === 'copy') return b.length === 1 ? [K('flash', 'Copy from flash memory'), K('running-config', 'Copy from running state'), K('startup-config', 'Copy from startup state'), K('tftp', 'Copy from TFTP server')] : [];
  if (first === 'clear') return b.length === 1 ? [K('arp', 'Clear ARP cache'), K('counters', 'Clear interface counters'), K('ip', 'Clear IP')].map(n => typeof n === 'string' ? K(n) : n) : [];
  if (first === 'debug') {
    if (b.length === 1) return [K('all', 'All debug'), K('ip', 'IP debugging')];
    const r = resolveKeyword(b[1], ['all', 'ip']);
    return r.value === 'ip' && b.length === 2 ? [K('packet', 'IP packet'), K('routing', 'IP routing events')] : [];
  }
  if (first === 'banner') return b.length === 1 ? [K('exec', 'Exec banner'), K('login', 'Login banner'), K('motd', 'Message of the day banner')] : [];
  if (first === 'access-list') return b.length === 1 ? [K('<1-199>', 'Numbered access list', true)] : [];
  if (first === 'ping' || first === 'traceroute' || first === 'telnet') return b.length === 1 ? [K('<A.B.C.D>', 'IP address or hostname', true)] : [];
  if (first === 'erase') return b.length === 1 ? [K('startup-config', 'Erase startup-config') , K('nvram:', 'Erase NVRAM')] : [];
  return [];
}

export function completeCommand(device, session, input) {
  if (session?.pending) return { value: input, candidates: [] };
  const endsWithSpace = /\s$/.test(input);
  const parts = input.trim() ? input.trim().split(/\s+/) : [];
  let fragment = '';
  if (!endsWithSpace && parts.length) fragment = parts.pop();
  const cands = contextualCandidates(device, session, parts);
  if (!cands.length) return { value: input, candidates: [] };
  const fragLower = fragment.toLowerCase();
  const matches = fragLower ? cands.filter(c => c.name.toLowerCase().startsWith(fragLower)) : cands;
  if (!matches.length) return { value: input, candidates: [] };
  const rebuild = (last) => (parts.length ? `${parts.join(' ')} ` : '') + last;
  if (matches.length === 1) {
    const m = matches[0];
    if (m.name.toLowerCase() === fragLower && !endsWithSpace) return { value: `${input} `, candidates: [] };
    return { value: rebuild(m.name) + (m.placeholder ? '' : ' '), candidates: [] };
  }
  // 공통 접두사까지만 확장
  let common = matches[0].name.toLowerCase();
  for (const m of matches.slice(1)) {
    let i = 0;
    while (i < common.length && i < m.name.length && common[i] === m.name[i].toLowerCase()) i++;
    common = common.slice(0, i);
  }
  if (common.length > fragLower.length) {
    const extended = rebuild(matches[0].name.slice(0, common.length));
    return { value: extended, candidates: matches };
  }
  return { value: input, candidates: matches };
}

function helpForContext(device, session, beforeRaw) {
  const cands = contextualCandidates(device, session, beforeRaw);
  if (cands.length) return formatKeywordHelp(cands);
  return helpText(session);
}

// '?' 키를 누른 즉시 보여줄 컨텍스트 도움말 (엔터 불필요)
export function getHelpText(device, session, input) {
  const before = String(input || '').trim() ? String(input).trim().split(/\s+/) : [];
  return helpForContext(device, session, before);
}

function effectiveOspfRid(device) {
  if (device.ospf?.routerId) return device.ospf.routerId;
  const ips = l3InterfaceList(device).filter(i => !i.shutdown && i.ip).map(i => i.ip).sort((a, b) => (ipToInt(a) || 0) - (ipToInt(b) || 0));
  return ips[0] || '0.0.0.0';
}

function adjEndpoint(device, ifaceName) {
  if (device.type === 'router') {
    const i = getInterface(device, ifaceName);
    return i ? { ip: i.ip || '', mask: i.mask || '', name: i.name, short: i.short, shutdown: i.shutdown, rawName: i.name, ospfIface: i } : null;
  }
  if (device.type === 'l3switch') {
    const port = getSwitchPort(device, ifaceName);
    if (!port) return null;
    if (port.routedPort) {
      return { ip: port.ip || '', mask: port.mask || '', name: port.name, short: port.short, shutdown: port.shutdown, rawName: port.name, ospfIface: port };
    }
    const vlan = port.mode === 'trunk' ? Number(port.nativeVlan || 1) : Number(port.accessVlan || 1);
    const svi = (device.svis || []).find(s => s.vlan === vlan);
    return {
      ip: svi?.ip || '', mask: svi?.mask || '', name: `Vlan${vlan}`, short: `Vlan${vlan}`,
      shutdown: port.shutdown || (svi ? svi.shutdown : true), rawName: port.name,
      ospfIface: { ip: svi?.ip || '', shutdown: false, ospf: svi?.ospf || null },
    };
  }
  return null;
}

const isL3NodeCli = (d) => !!d && (d.type === 'router' || d.type === 'l3switch');

function computeProtocolAdjacencies(state, protocol) {
  const map = new Map();
  const isPassive = (dev, ep) => ((dev[protocol]?.passiveInterfaces || []).some(p => p === ep.name || p === ep.rawName));
  for (const link of state.links) {
    const a = getDevice(state, link.a.deviceId);
    const b = getDevice(state, link.b.deviceId);
    if (!isL3NodeCli(a) || !isL3NodeCli(b)) continue;
    const ea = adjEndpoint(a, link.a.ifaceName);
    const eb = adjEndpoint(b, link.b.ifaceName);
    if (!ea || !eb || ea.shutdown || eb.shutdown || !ea.ip || !eb.ip) continue;
    if (!sameSubnet(ea.ip, ea.mask, eb.ip)) continue;
    if (protocol === 'ospf') {
      if (!a.ospf?.enabled || !b.ospf?.enabled) continue;
      if (isPassive(a, ea) || isPassive(b, eb)) continue;
      const areaA = ospfAreaForInterface(a, ea.ospfIface);
      const areaB = ospfAreaForInterface(b, eb.ospfIface);
      if (areaA === null || areaB === null || Number(areaA) !== Number(areaB)) continue;
    } else if (protocol === 'eigrp') {
      if (!a.eigrp?.enabled || !b.eigrp?.enabled) continue;
      if (Number(a.eigrp.as) !== Number(b.eigrp.as)) continue;
      if (isPassive(a, ea) || isPassive(b, eb)) continue;
      const adv = (dev, ep) => (dev.eigrp.networks || []).some(n => ipInWildcard(ep.ip, n.network, n.wildcard));
      if (!adv(a, ea) || !adv(b, eb)) continue;
    } else if (protocol === 'bgp') {
      if (!a.bgp?.enabled || !b.bgp?.enabled) continue;
      const peerAB = (a.bgp.neighbors || []).some(n => n.ip === eb.ip && Number(n.remoteAs) === Number(b.bgp.as));
      const peerBA = (b.bgp.neighbors || []).some(n => n.ip === ea.ip && Number(n.remoteAs) === Number(a.bgp.as));
      if (!peerAB || !peerBA) continue;
    }
    const key = `${a.id}|${b.id}|${ea.name}|${eb.name}`;
    map.set(key, {
      protocol, key,
      aId: a.id, bId: b.id, aIface: ea.name, bIface: eb.name, aIp: ea.ip, bIp: eb.ip,
      aRid: effectiveOspfRid(a), bRid: effectiveOspfRid(b),
      aPid: protocol === 'ospf' ? (a.ospf.pid || 1) : protocol === 'eigrp' ? (a.eigrp.as || 100) : (a.bgp.as || 65001),
      bPid: protocol === 'ospf' ? (b.ospf.pid || 1) : protocol === 'eigrp' ? (b.eigrp.as || 100) : (b.bgp.as || 65001),
    });
  }
  return map;
}

export function computeOspfAdjacencies(state) {
  return computeProtocolAdjacencies(state, 'ospf');
}

export function stpPortStateMap(state) {
  const map = new Map();
  for (const d of state.devices) {
    if (d.type !== 'switch' && d.type !== 'l3switch') continue;
    const st = computeStpState(state, d);
    for (const p of d.ports || []) {
      if (!p.linkId) continue;
      map.set(`${d.id}|${p.name}`, st.get(p.name) || 'forwarding');
    }
  }
  return map;
}

export function captureNeighborState(state) {
  return {
    ospf: computeProtocolAdjacencies(state, 'ospf'),
    eigrp: computeProtocolAdjacencies(state, 'eigrp'),
    bgp: computeProtocolAdjacencies(state, 'bgp'),
    stp: stpPortStateMap(state),
  };
}

export function ospfAdjacencyLogLines(adj, forDeviceId, formed = true, lostReason = 'Dead timer expired') {
  const isA = adj.aId === forDeviceId;
  const rid = isA ? adj.bRid : adj.aRid;
  const iface = isA ? adj.aIface : adj.bIface;
  const pid = isA ? adj.aPid : adj.bPid;
  if (formed) {
    return [
      `%OSPF-5-ADJCHG: Process ${pid}, Neighbor ${rid} on ${iface} from EXSTART to FULL, Exchange Done`,
      `%OSPF-5-ADJCHG: Process ${pid}, Neighbor ${rid} on ${iface} from LOADING to FULL, Loading Done`,
    ];
  }
  return [`%OSPF-5-ADJCHG: Process ${pid}, Neighbor ${rid} on ${iface} from FULL to DOWN, Neighbor Down: ${lostReason}`];
}

export function neighborLogLines(kind, adj, forDeviceId, formed = true, lostReason = null) {
  const isA = adj.aId === forDeviceId;
  if (kind === 'ospf') return ospfAdjacencyLogLines(adj, forDeviceId, formed, lostReason || 'Dead timer expired');
  const ip = isA ? adj.bIp : adj.aIp;
  const iface = isA ? adj.aIface : adj.bIface;
  const pid = isA ? adj.aPid : adj.bPid;
  if (kind === 'eigrp') {
    return [formed
      ? `%DUAL-5-NBRCHANGE: IP-EIGRP ${pid}: Neighbor ${ip} (${iface}) is up: new adjacency`
      : `%DUAL-5-NBRCHANGE: IP-EIGRP ${pid}: Neighbor ${ip} (${iface}) is down: ${lostReason || 'retry limit exceeded'}`];
  }
  // bgp
  return [formed
    ? `%BGP-5-ADJCHANGE: neighbor ${ip} Up`
    : `%BGP-5-ADJCHANGE: neighbor ${ip} Down BGP Notification sent`];
}

function endpointDownAfter(state, adj) {
  for (const [devId, ifaceName] of [[adj.aId, adj.aIface], [adj.bId, adj.bIface]]) {
    const dev = getDevice(state, devId);
    if (!dev) return true;
    if (dev.type === 'router') {
      const i = getInterface(dev, ifaceName);
      if (!i || i.shutdown) return true;
    } else if (dev.type === 'l3switch') {
      if (String(ifaceName).startsWith('Vlan')) {
        const svi = (dev.svis || []).find(s => `Vlan${s.vlan}` === ifaceName);
        if (!svi || svi.shutdown) return true;
      } else {
        const p = getSwitchPort(dev, ifaceName);
        if (!p || p.shutdown) return true;
      }
    }
  }
  return false;
}

export function diffNeighborState(before, after, state) {
  const events = [];
  for (const kind of ['ospf', 'eigrp', 'bgp']) {
    const bMap = before?.[kind] || new Map();
    const aMap = after?.[kind] || new Map();
    for (const [key, adj] of aMap) {
      if (bMap.has(key)) continue;
      for (const did of [adj.aId, adj.bId]) {
        events.push({ deviceId: did, lines: neighborLogLines(kind, adj, did, true) });
      }
    }
    for (const [key, adj] of bMap) {
      if (aMap.has(key)) continue;
      const down = endpointDownAfter(state, adj);
      const reason = kind === 'ospf'
        ? (down ? 'Interface down or detached' : 'Dead timer expired')
        : kind === 'eigrp'
          ? (down ? 'Interface Goodbye received' : 'retry limit exceeded')
          : null;
      for (const did of [adj.aId, adj.bId]) {
        events.push({ deviceId: did, lines: neighborLogLines(kind, adj, did, false, reason) });
      }
    }
  }
  const bStp = before?.stp || new Map();
  const aStp = after?.stp || new Map();
  for (const [key, afterState] of aStp) {
    const beforeState = bStp.get(key);
    if (beforeState === undefined || beforeState === afterState) continue;
    const sep = key.indexOf('|');
    const devId = key.slice(0, sep);
    const portName = key.slice(sep + 1);
    const dev = getDevice(state, devId);
    const display = dev?.spanningTree?.mode === 'rstp' && afterState === 'blocking' ? 'discarding' : afterState;
    events.push({ deviceId: devId, lines: [`%SPANTREE-5-PORTSTATE: Port ${portName} entered ${display} state`] });
  }
  return events;
}

function showNtpStatusText(device) {
  const lines = [];
  const servers = device.ntpServers || [];
  if (device.ntpMaster) {
    lines.push(`Clock is synchronized (master, stratum ${device.ntpMaster})`);
  } else if (device.ntpClock) {
    lines.push(`Clock is synchronized, stratum ${device.ntpClock.stratum}, peer is ${device.ntpClock.serverIp} (synced at ${device.ntpClock.syncedAt})`);
  } else {
    lines.push('Clock is unsynchronized, stratum 16, no sync peer');
  }
  if (servers.length) {
    lines.push('', 'address      ref clock      st     when  poll reach  delay  offset   disp');
    for (const ip of servers) {
      const synced = device.ntpClock?.serverIp === ip;
      lines.push(`${ip} ${synced ? '~' : '-'}     0.0000    0.0000   0.0000  0.0000`);
    }
  }
  const now = clockNowFor(device);
  const pad = (n) => String(n).padStart(2, '0');
  lines.push(``, `Local time: *${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}.${String(now.getMilliseconds()).padStart(3, '0')} UTC ${now.toUTCString().slice(0, 16)}`);
  return lines.join('\n');
}

function handleNtpCommand(state, device, orig, lower, raw, prompt) {
  if (lower[1] === 'server') {
    const ip = resolveTargetIP(state, device, orig[2]);
    if (!ip) return { output: '% Incomplete command.' };
    if (!Array.isArray(device.ntpServers)) device.ntpServers = [];
    if (!device.ntpServers.includes(ip)) device.ntpServers.push(ip);
    const res = ntpSync(state, device.id, ip);
    const lines = res.success
      ? [`%NTP: synchronized to ${ip}, stratum ${res.stratum}`]
      : [`%NTP: failed to synchronize with ${ip} (${res.reason})`];
    return { output: lines.join('\n'), meta: { pingInfo: { prefix: [], suffix: lines, trace: res, dstIP: ip } } };
  }
  if (lower[1] === 'master') {
    device.ntpMaster = parseInt(orig[2], 10) || 8;
    return { output: '' };
  }
  return { output: invalidMsg(raw, orig[1] || orig[0], prompt) };
}

function handleClockSet(device, orig, lower, raw, prompt) {
  if (lower[1] !== 'set') return { output: invalidMsg(raw, orig[1] || orig[0], prompt) };
  const m = String(orig[2] || '').match(/^(\d{1,2}):(\d{2}):(\d{2})$/);
  const months = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
  const mon = months[String(orig[4] || '').toLowerCase().slice(0, 3)];
  const day = parseInt(orig[3], 10);
  const year = parseInt(orig[5], 10);
  if (!m || !mon || !Number.isFinite(day) || !Number.isFinite(year)) return { output: '% Incomplete command.' };
  device.clockOverride = { hours: Number(m[1]), minutes: Number(m[2]), seconds: Number(m[3]), day, month: mon, year, realSetAt: Date.now() };
  return { output: '' };
}

function showVersionText(device) {
  return [
    `Kopolio NetOS Software, ${device.model} Software (KR1000-UNIVERSAL-M), Version 15.1(4)M12, RELEASE SOFTWARE (fc1)`,
    'Support: https://kopolio.dev/support',
    'Copyright (c) 2020-2026 Kopolio Systems, Inc.',
    'Compiled Tue 06-Oct-20 05:36 by prod_rel_team',
    '',
    `${device.hostname} uptime is 0 days, 0 hours, 12 minutes`,
    'System returned to ROM by power-on',
    'System image file is "flash0:kr1000-netos.bin"',
    '',
    'This product contains cryptographic features and is subject to the',
    'United States and local country laws governing import, export, distribution and use.',
    '',
    `Kopolio ${device.model} (revision 2.0) with 482304K/49152K bytes of memory.`,
    `Processor board ID FTX00000000`,
    `2 Gigabit Ethernet interfaces`,
    `DRAM configuration is 64 bits wide with parity disabled.`,
    '255K bytes of non-volatile configuration memory.',
    '125440K bytes of ATA System CompactFlash 0 (Read/Write)',
    '',
    'License Level: ipbase',
    'License Type: Permanent',
    'Next reload license Level: ipbase',
    '',
    'Configuration register is 0x2102',
  ].join('\n');
}

const HELP = {
  user: ['  enable', '  ping <A.B.C.D>', '  show version', '  show ip route', '  show ip interface brief', '  show running-config', '  exit'],
  priv: ['  configure terminal', '  copy running-config startup-config', '  write memory', '  erase startup-config', '  reload', '  debug ip packet / debug ip routing', '  show running-config', '  show startup-config', '  show ip route', '  show ip protocols', '  show ip interface brief', '  show interfaces', '  show arp', '  show cdp neighbors', '  show access-lists', '  show ip nat translations', '  show version', '  telnet <A.B.C.D>', '  ping <A.B.C.D>', '  traceroute <A.B.C.D>', '  terminal length 0', '  disable / exit'],
  global: ['  hostname <name>', '  interface <type slot/port>', '  ip route <prefix> <mask> <next-hop|interface>', '  ip host <name> <ip>', '  ip access-list standard|extended <name>', '  access-list <1-199> permit|deny ...', '  ip nat inside source list <acl> interface <iface> overload', '  ip nat inside source static <local> <global>', '  router rip | ospf <pid> | eigrp <as> | bgp <as>', '  line vty 0 4', '  banner motd #text#', '  enable secret <pw>', '  no ip route ...', '  do show ip route', '  exit / end'],
  iface: ['  ip address <A.B.C.D> <mask>', '  no ip address', '  ip ospf <pid> area <n>', '  ip access-group <name|num> in|out', '  ip nat inside|outside', '  shutdown / no shutdown', '  description <text>', '  bandwidth <kbps>', '  duplex full|half|auto', '  speed <10|100|1000>', '  mtu <bytes>', '  exit / end'],
  rip: ['  network <A.B.C.D>', '  version 2', '  passive-interface <iface>', '  redistribute static', '  default-information originate', '  timers basic <update> <invalid> <holdown> <flush>', '  no auto-summary / auto-summary', '  exit / end'],
  ospf: ['  network <A.B.C.D> <wildcard> area <n>', '  router-id <A.B.C.D>', '  passive-interface <iface>', '  redistribute static', '  default-information originate', '  log-adjacency-changes', '  exit / end'],
  eigrp: ['  network <A.B.C.D> <wildcard>', '  passive-interface <iface>', '  redistribute static', '  default-information originate', '  exit / end'],
  bgp: ['  neighbor <A.B.C.D> remote-as <as>', '  network <prefix> mask <mask>', '  redistribute static', '  router-id <A.B.C.D>', '  exit / end'],
  line: ['  password <password>', '  login', '  transport input telnet | ssh | all', '  exec-timeout <min> <sec>', '  exit / end'],
  vlan: ['  name <vlan-name>', '  state active | suspend', '  exit / end'],
  'acl-std': ['  permit|deny <A.B.C.D> [<wildcard>]', '  permit host <A.B.C.D> / permit any', '  exit / end'],
  'acl-ext': ['  permit|deny icmp|tcp|udp|ip <src> <dst> [eq <port>]', '  exit / end'],
};

function helpText(session) {
  return (HELP[session.mode] || HELP.user).join('\n');
}

function lineProtocolState(state) {
  const map = new Map();
  for (const d of state.devices) {
    if (d.type === 'router') {
      for (const iface of d.interfaces) {
        map.set(`${d.id}|${iface.name}`, ifaceLineProtocol(state, d, iface).protocol === 'up');
      }
    } else if (d.type === 'switch') {
      for (const port of d.ports || []) {
        let up = false;
        if (!port.shutdown && port.linkId) {
          const link = state.links.find(l => l.id === port.linkId);
          up = !!link && linkStatus(state, link).up;
        }
        map.set(`${d.id}|${port.name}`, up);
      }
    }
  }
  return map;
}

export function executeCommand(state, device, session, rawInput) {
  const raw = String(rawInput ?? '');
  const wasPending = !!session.pending;
  const before = lineProtocolState(state);
  const beforeNeighbor = captureNeighborState(state);
  const result = device.type === 'switch'
    ? executeSwitchInternal(state, device, session, raw, false)
    : device.type === 'l3switch'
      ? executeL3Internal(state, device, session, raw, false)
      : executeInternal(state, device, session, raw, false);
  const after = lineProtocolState(state);
  const afterNeighbor = captureNeighborState(state);
  const syslogEvents = [];
  for (const [key, upAfter] of after) {
    if (before.get(key) === upAfter) continue;
    const sep = key.indexOf('|');
    const devId = key.slice(0, sep);
    const ifaceName = key.slice(sep + 1);
    const dev = getDevice(state, devId);
    const iface = dev ? getInterface(dev, ifaceName) : null;
    const short = iface ? iface.short : ifaceName;
    const lines = [
      `%LINK-5-CHANGED: Interface ${ifaceName}, changed state to ${upAfter ? 'up' : 'down'}`,
      `%LINEPROTO-5-UPDOWN: Line protocol on Interface ${ifaceName}, changed state to ${upAfter ? 'up' : 'down'}`,
    ];
    syslogEvents.push({ deviceId: devId, ifaceName, ifnameShort: short, up: upAfter, lines });
  }
  syslogEvents.push(...diffNeighborState(beforeNeighbor, afterNeighbor, state));
  if (syslogEvents.length) {
    result.meta = { ...(result.meta || {}), syslogEvents };
    const ownLines = syslogEvents.filter(e => e.deviceId === device.id).flatMap(e => e.lines);
    if (ownLines.length) {
      result.output = result.output ? `${result.output}\n${ownLines.join('\n')}` : ownLines.join('\n');
    }
  }
  if (raw.trim() && !wasPending) session.history.push(raw.trim());
  return result;
}

// 호스트명 해석: IP → ip host 테이블 → 디바이스명
export function resolveTargetIP(state, device, token) {
  if (!token) return null;
  if (isValidIP(token)) return token;
  const lower = String(token).toLowerCase();
  const hostEntry = (device.ipHosts || []).find(h => h.name.toLowerCase() === lower);
  if (hostEntry) return hostEntry.ip;
  const found = state.devices.find(d => d.label.toLowerCase() === lower || (d.hostname || '').toLowerCase() === lower);
  if (found) return primaryIP(found) || null;
  return null;
}

function runPingCommand(state, device, dstToken, count = 5, size = 100) {
  const dst = resolveTargetIP(state, device, dstToken);
  if (!dst) return { output: `% Unknown host or invalid IP address: ${dstToken}` };
  const trace = pingTrace(state, device.id, dst, { count });
  const { body, summary } = buildPingResultLines(trace);
  const prefix = ['Type escape sequence to abort.', `Sending ${count}, ${size}-byte ICMP Echos to ${dst}, timeout is 2 seconds:`];
  const suffix = [body, summary];
  if ((device.debug || []).includes('ip packet')) {
    for (const e of trace.request?.events || []) {
      if (e.kind === 'routing') suffix.push(`IP: ${e.info}`);
    }
    for (const h of trace.request?.hops || []) {
      suffix.push(`IP: s=${h.signal?.srcIP || ''} (${h.signal?.srcMac || ''}) d=${h.signal?.dstIP || ''} (${h.signal?.dstMac || ''}) len=46`);
    }
  }
  return {
    output: [...prefix, ...suffix].join('\n'),
    meta: { pingInfo: { prefix, suffix, trace, dstIP: dst } },
  };
}

const ACL_PORT_NAMES = { www: 80, http: 80, https: 443, telnet: 23, ssh: 22, domain: 53, smtp: 25, pop3: 110, ftp: 21, snmp: 161 };

function parseAclEndpoint(tokens, i) {
  const t = String(tokens[i] || '').toLowerCase();
  if (t === 'any') return { spec: { kind: 'any' }, next: i + 1 };
  if (t === 'host') {
    if (!isValidIP(tokens[i + 1])) return null;
    return { spec: { kind: 'host', ip: tokens[i + 1] }, next: i + 2 };
  }
  if (isValidIP(tokens[i])) {
    if (!isValidIP(tokens[i + 1])) return null;
    return { spec: { kind: 'network', network: tokens[i], wildcard: tokens[i + 1] }, next: i + 2 };
  }
  return null;
}

export function parseAclRule(tokens, isExtended) {
  const action = String(tokens[0] || '').toLowerCase();
  if (action !== 'permit' && action !== 'deny') return null;
  let idx = 1;
  let protocol = null;
  if (isExtended) {
    const maybe = String(tokens[idx] || '').toLowerCase();
    if (['icmp', 'tcp', 'udp', 'ip', 'gre', 'esp', 'ah'].includes(maybe)) { protocol = maybe; idx++; }
    else protocol = 'ip';
  }
  const srcRes = parseAclEndpoint(tokens, idx);
  if (!srcRes) return null;
  idx = srcRes.next;
  let dst = null;
  let dstPort = null;
  if (isExtended) {
    const dstRes = parseAclEndpoint(tokens, idx);
    if (!dstRes) return null;
    dst = dstRes.spec;
    idx = dstRes.next;
    if (idx < tokens.length) {
      const op = String(tokens[idx]).toLowerCase();
      if (op === 'eq') {
        const pTok = String(tokens[idx + 1] || '').toLowerCase();
        const p = ACL_PORT_NAMES[pTok] ?? parseInt(pTok, 10);
        if (!Number.isFinite(p)) return null;
        dstPort = { start: p, end: p };
        idx += 2;
      } else if (op === 'range') {
        const a = parseInt(tokens[idx + 1], 10), b = parseInt(tokens[idx + 2], 10);
        if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
        dstPort = { start: a, end: b };
        idx += 3;
      } else return null;
    }
  }
  if (idx < tokens.length) return null;
  return { action, protocol, src: srcRes.spec, dst, dstPort, matches: 0 };
}

export function findOrCreateAcl(device, { name, id = null, type }) {
  if (!device.acls) device.acls = [];
  let acl = id !== null && id !== undefined
    ? device.acls.find(a => String(a.id) === String(id))
    : device.acls.find(a => String(a.name) === String(name));
  if (!acl) {
    acl = { name: String(name ?? id), type, id, rules: [] };
    device.acls.push(acl);
  }
  return acl;
}

// 대화형 대기 상태 소비 (라우터/스위치 공용): 처리했으면 결과, 아니면 null
function consumePending(state, device, session, raw, inDo) {
  if (!session.pending || inDo) return null;
  const trimmed = raw.trim();
  const answer = trimmed;
  const lowerAns = answer.toLowerCase();
  if (session.pending.type === 'reload') {
    const yes = !lowerAns || lowerAns === 'yes' || lowerAns === 'y';
    session.pending = null;
    if (!yes) return { output: '% Reload aborted' };
    const lines = ['Reloading...'];
    const allIfaces = device.interfaces || device.ports || [];
    const upIfaces = allIfaces.filter(i => lineProtocolState(state).get(`${device.id}|${i.name}`));
    for (const i of upIfaces) lines.push(`%LINEPROTO-5-UPDOWN: Line protocol on Interface ${i.name}, changed state to down`);
    for (const i of upIfaces) lines.push(`%LINEPROTO-5-UPDOWN: Line protocol on Interface ${i.name}, changed state to up`);
    return { output: lines.join('\n') };
  }
  if (session.pending.type === 'erase') {
    const yes = !lowerAns || lowerAns === 'yes' || lowerAns === 'y';
    session.pending = null;
    if (!yes) return { output: '% Erase aborted' };
    device.startup = null;
    return { output: 'Erasing the nvram filesystem will erase all configuration files!  Continue? [confirm]\nErase of nvram: complete' };
  }
  if (session.pending.type === 'ping') {
    const step = session.pending.step;
    const key = PING_PROMPTS[step].key;
    let value = answer;
    if (!value) value = PING_PROMPTS[step].def || '';
    if (key === 'target') {
      if (!value) return { output: '' }; // 다시 묻는다 (프롬프트 유지)
      if (!resolveTargetIP(state, device, value)) return { output: `% Invalid destination address: ${value}` };
    }
    session.pending.answers[key] = value;
    session.pending.step++;
    if (session.pending.step < PING_PROMPTS.length) return { output: '' };
    const answers = session.pending.answers;
    session.pending = null;
    const count = parseInt(answers.count, 10) || 5;
    const size = parseInt(answers.size, 10) || 100;
    return runPingCommand(state, device, answers.target, count, size);
  }
  session.pending = null;
  return null;
}

// ---------------- 스위치(KS-3000) CLI ----------------
function ensureSwitchVlan(device, id) {
  if (!Array.isArray(device.vlans)) device.vlans = [{ id: 1, name: 'default', state: 'active' }];
  let v = device.vlans.find(x => x.id === id);
  if (!v) { v = { id, name: `VLAN${id}`, state: 'active' }; device.vlans.push(v); }
  return v;
}

function parseVlanListString(s) {
  const out = new Set();
  for (const part of String(s).split(',')) {
    const t = part.trim();
    if (!t) continue;
    if (t.includes('-')) {
      const [a, b] = t.split('-').map(x => parseInt(x, 10));
      if (Number.isFinite(a) && Number.isFinite(b)) for (let i = Math.min(a, b); i <= Math.max(a, b); i++) if (i >= 1 && i <= 4094) out.add(i);
    } else {
      const n = parseInt(t, 10);
      if (Number.isFinite(n) && n >= 1 && n <= 4094) out.add(n);
    }
  }
  return [...out].sort((a, b) => a - b);
}

function formatVlanList(allowed) {
  if (allowed === 'all' || !Array.isArray(allowed)) return 'all';
  if (!allowed.length) return 'none';
  const sorted = [...allowed].sort((a, b) => a - b);
  const ranges = [];
  let start = sorted[0], prev = sorted[0];
  for (const n of sorted.slice(1)) {
    if (n === prev + 1) { prev = n; continue; }
    ranges.push(start === prev ? `${start}` : `${start}-${prev}`);
    start = n; prev = n;
  }
  ranges.push(start === prev ? `${start}` : `${start}-${prev}`);
  return ranges.join(',');
}

function snapshotSwitchConfig(device) {
  return JSON.parse(JSON.stringify({
    hostname: device.hostname,
    ports: (device.ports || []).map(p => { const c = { ...p }; delete c.linkId; return c; }),
    vlans: device.vlans || [],
    spanningTree: device.spanningTree,
    macStatic: device.macStatic || [],
    net: device.net,
    sviVlan: device.sviVlan ?? 1,
    sviShutdown: device.sviShutdown ?? true,
    dnsServers: device.dnsServers || [],
    ntpServers: device.ntpServers || [],
    ntpMaster: device.ntpMaster || 0,
    enableSecret: device.enableSecret || '',
  }));
}

export function saveSwitchStartupConfig(device) {
  device.startup = snapshotSwitchConfig(device);
}

export function applySwitchSnapshot(device, snap) {
  if (!snap) return false;
  device.hostname = snap.hostname;
  device.label = snap.hostname;
  for (const sp of snap.ports || []) {
    const port = getSwitchPort(device, sp.name);
    if (!port) continue;
    for (const k of ['mode', 'accessVlan', 'nativeVlan', 'allowedVlans', 'shutdown', 'description', 'duplex', 'speed', 'mtu', 'portfast', 'channelGroup', 'lacpMode', 'stpCost', 'stpPriority', 'portSecurity']) {
      if (sp[k] !== undefined) port[k] = sp[k];
    }
  }
  device.vlans = JSON.parse(JSON.stringify(snap.vlans || [{ id: 1, name: 'default', state: 'active' }]));
  if (snap.spanningTree) device.spanningTree = JSON.parse(JSON.stringify(snap.spanningTree));
  device.macStatic = JSON.parse(JSON.stringify(snap.macStatic || []));
  if (snap.net) device.net = JSON.parse(JSON.stringify(snap.net));
  device.sviVlan = snap.sviVlan ?? 1;
  device.sviShutdown = snap.sviShutdown ?? true;
  device.dnsServers = snap.dnsServers || [];
  device.ntpServers = snap.ntpServers || [];
  device.ntpMaster = snap.ntpMaster || 0;
  device.enableSecret = snap.enableSecret || '';
  return true;
}

export function renderSwitchRunningConfig(device, cfgOverride) {
  const cfg = cfgOverride || snapshotSwitchConfig(device);
  const vc = cfg.spanningTree || {};
  const lines = ['!', `hostname ${cfg.hostname}`];
  if (cfg.enableSecret) lines.push(`enable secret ${cfg.enableSecret}`);
  for (const e of cfg.macStatic || []) lines.push(`mac address-table static ${e.mac} vlan ${e.vlan} interface ${e.portName}`);
  if (vc.mode && vc.mode !== 'pvst') lines.push(`spanning-tree mode ${vc.mode}`);
  for (const [vid, pri] of Object.entries(vc.priorities || {})) lines.push(`spanning-tree vlan ${vid} priority ${pri}`);
  if (vc.priority && Number(vc.priority) !== 32768 && !Object.keys(vc.priorities || {}).length) lines.push(`spanning-tree vlan 1 priority ${vc.priority}`);
  lines.push('!');
  for (const port of cfg.ports || []) {
    lines.push(`interface ${port.name}`);
    if (port.description) lines.push(` description ${port.description}`);
    if (port.mode === 'trunk') {
      lines.push(' switchport mode trunk');
      if (Number(port.nativeVlan) !== 1) lines.push(` switchport trunk native vlan ${port.nativeVlan}`);
      if (Array.isArray(port.allowedVlans)) lines.push(` switchport trunk allowed vlan ${formatVlanList(port.allowedVlans)}`);
    } else if (port.mode === 'dynamic') {
      lines.push(' switchport mode dynamic desirable');
      if (Number(port.accessVlan) !== 1) lines.push(` switchport access vlan ${port.accessVlan}`);
    } else if (Number(port.accessVlan) !== 1) {
      lines.push(` switchport access vlan ${port.accessVlan}`);
    }
    const sec = port.portSecurity;
    if (sec?.enabled) {
      lines.push(' switchport port-security');
      if (sec.maximum && Number(sec.maximum) !== 2) lines.push(` switchport port-security maximum ${sec.maximum}`);
      if (sec.violation && sec.violation !== 'shutdown') lines.push(` switchport port-security violation ${sec.violation}`);
      for (const m of sec.macs || []) lines.push(` switchport port-security mac-address ${m}`);
    }
    if (port.portfast) lines.push(' spanning-tree portfast');
    if (port.channelGroup) lines.push(` channel-group ${port.channelGroup} mode ${port.lacpMode || 'active'}`);
    if (port.stpCost) lines.push(` spanning-tree cost ${port.stpCost}`);
    if (port.stpPriority) lines.push(` spanning-tree port-priority ${port.stpPriority}`);
    if (port.duplex) lines.push(` duplex ${port.duplex}`);
    if (port.speed) lines.push(` speed ${port.speed}`);
    if (port.mtu) lines.push(` mtu ${port.mtu}`);
    lines.push(port.shutdown ? ' shutdown' : ' no shutdown');
    lines.push('!');
  }
  // SVI 블록
  const sviVlanId = cfg.sviVlan ?? 1;
  lines.push(`interface Vlan${sviVlanId}`);
  if (cfg.net?.ip && cfg.net?.mask) lines.push(` ip address ${cfg.net.ip} ${cfg.net.mask}`);
  lines.push(cfg.sviShutdown ? ' shutdown' : ' no shutdown');
  lines.push('!');
  for (const v of (cfg.vlans || []).filter(x => x.id !== 1)) {
    lines.push(`vlan ${v.id}`);
    if (v.name && v.name !== `VLAN${v.id}`) lines.push(` name ${v.name}`);
    if (v.state && v.state !== 'active') lines.push(` state ${v.state}`);
    lines.push('!');
  }
  if (cfg.net?.gateway) lines.push(`ip default-gateway ${cfg.net.gateway}`);
  for (const ip of cfg.dnsServers || []) lines.push(`ip name-server ${ip}`);
  for (const nip of cfg.ntpServers || []) lines.push(`ntp server ${nip}`);
  if (cfg.ntpMaster) lines.push(`ntp master ${cfg.ntpMaster}`);
  lines.push('end');
  return lines.join('\n');
}

function showSwitchMacTable(device, filter, address) {
  const lines = ['          Mac Address Table', '-------------------------------------------', 'Vlan    Mac Address       Type        Ports'];
  let count = 0;
  const entries = [];
  for (const [key, portName] of Object.entries(device.macTable || {})) {
    const { vlan, mac } = parseMacKey(key);
    entries.push({ vlan, mac, type: 'Dynamic', portName });
  }
  for (const e of device.macStatic || []) entries.push({ vlan: e.vlan, mac: e.mac.toUpperCase(), type: 'Static', portName: e.portName });
  entries.sort((a, b) => (a.vlan - b.vlan) || a.mac.localeCompare(b.mac));
  for (const e of entries) {
    if (filter === 'dynamic' && e.type !== 'Dynamic') continue;
    if (filter === 'static' && e.type !== 'Static') continue;
    if (address && e.mac !== String(address).toUpperCase()) continue;
    lines.push(`${String(e.vlan).padEnd(8)}${e.mac.padEnd(18)}${e.type.padEnd(12)}${e.portName}`);
    count++;
  }
  lines.push(`Total Mac Addresses for this criterion: ${count}`);
  return lines.join('\n');
}

function showVlanBriefText(device) {
  const lines = [`${'VLAN'.padEnd(5)}${'Name'.padEnd(33)}${'Status'.padEnd(9)}Ports`];
  const vlans = [...(device.vlans || [])].sort((a, b) => a.id - b.id);
  for (const v of vlans) {
    const ports = (device.ports || []).filter(p => p.mode !== 'trunk' && Number(p.accessVlan) === v.id).map(p => p.short);
    lines.push(`${String(v.id).padEnd(5)}${v.name.padEnd(33)}${(v.state || 'active').padEnd(9)}${ports.join(', ')}`);
  }
  return lines.join('\n');
}

function showVlanDetailText(device, token) {
  const vlans = device.vlans || [];
  const found = /^\d+$/.test(token || '')
    ? vlans.find(v => v.id === Number(token))
    : vlans.find(v => v.name.toLowerCase() === String(token || '').toLowerCase());
  if (!found) return `% VLAN ${token} not found`;
  const access = (device.ports || []).filter(p => p.mode !== 'trunk' && Number(p.accessVlan) === found.id).map(p => p.short);
  const tagged = (device.ports || []).filter(p => p.mode === 'trunk' && (p.allowedVlans === 'all' || Array.isArray(p.allowedVlans) && p.allowedVlans.includes(found.id))).map(p => p.short);
  return [
    `VLAN ${found.id}:`,
    `  Name: ${found.name}`,
    `  Status: ${found.state || 'active'}`,
    `  Interfaces (access):`,
    `    ${access.join(', ') || '(none)'}`,
    `  Tagged Interfaces (trunk):`,
    `    ${tagged.join(', ') || '(none)'}`,
    `  MTU: 1500 bytes`,
  ].join('\n');
}

function switchPortLineProtocol(state, device, port) {
  if (port.shutdown) return { status: 'administratively down', protocol: 'down' };
  if (!port.linkId) return { status: 'notconnect', protocol: 'down' };
  const link = state.links.find(l => l.id === port.linkId);
  if (!link) return { status: 'notconnect', protocol: 'down' };
  return linkStatus(state, link).up ? { status: 'connected', protocol: 'up' } : { status: 'notconnect', protocol: 'down' };
}

function showSwitchInterfacesStatusText(state, device) {
  const lines = [`${'Port'.padEnd(10)}${'Name'.padEnd(19)}${'Status'.padEnd(15)}${'Vlan'.padEnd(10)}${'Duplex'.padEnd(9)}Speed Type`];
  for (const p of device.ports || []) {
    const { status } = switchPortLineProtocol(state, device, p);
    const vlanLabel = p.routedPort ? 'routed' : (p.mode === 'trunk' ? 'trunk' : String(p.accessVlan ?? 1));
    lines.push(`${p.short.padEnd(10)}${''.padEnd(19)}${status.padEnd(15)}${vlanLabel.padEnd(10)}${(p.duplex ? `full/${p.duplex}` : 'a-full').padEnd(9)}${p.speed || (p.typePrefix === 'gi' ? 'a-1000' : 'a-100')} 10/100BaseTX`);
  }
  return lines.join('\n');
}

function showSwitchInterfacesTrunkText(device) {
  const trunks = (device.ports || []).filter(p => p.mode === 'trunk');
  if (!trunks.length) return '(no trunk interfaces)';
  const lines = [`${'Port'.padEnd(12)}${'Mode'.padEnd(14)}${'Encapsulation'.padEnd(16)}${'Status'.padEnd(15)}Native vlan`];
  for (const p of trunks) {
    lines.push(`${p.short.padEnd(12)}${'on'.padEnd(14)}${'802.1q'.padEnd(16)}${p.shutdown ? 'administratively down'.padEnd(15) : (p.linkId ? 'connected'.padEnd(15) : 'notconnect'.padEnd(15))}${p.nativeVlan ?? 1}`);
    lines.push(`Port ${p.short} is allowed on the following VLANs: ${formatVlanList(p.allowedVlans)}`);
  }
  return lines.join('\n');
}

function showSwitchInterfaceDetailText(state, device, port) {
  const { status, protocol } = switchPortLineProtocol(state, device, port);
  const lines = [`${port.name} is ${status}, line protocol is ${protocol}`];
  if (port.description) lines.push(`  Description: ${port.description}`);
  lines.push(`  Hardware is ${port.typePrefix === 'gi' ? 'Gigabit Ethernet' : 'Fast Ethernet'}, address is ${device.mac}`);
  lines.push(`  MTU ${port.mtu || 1500} bytes, BW 100000 Kbit/sec, DLY 100 usec,`);
  if (port.mode === 'trunk') {
    lines.push(`  Port mode is trunk, native vlan ${port.nativeVlan ?? 1}`);
    lines.push(`  Allowed Vlans: ${formatVlanList(port.allowedVlans)}`);
  } else {
    const vlan = (device.vlans || []).find(v => v.id === Number(port.accessVlan));
    lines.push(`  Access Mode: VLAN ${port.accessVlan ?? 1} (${vlan?.name || 'default'})`);
  }
  if (port.portSecurity?.enabled) lines.push(`  Port Security: enabled, maximum ${port.portSecurity.maximum || 2}, violation ${port.portSecurity.violation || 'shutdown'}`);
  lines.push(`  Spanning Tree: ${computeStpState(state, device).get(port.name) || 'forwarding'}${port.portfast ? ', portfast' : ''}`);
  lines.push('  reliability 255/255, txload 1/255, rxload 1/255');
  lines.push('!');
  return lines.join('\n');
}

function showEtherChannelText(state, device) {
  const groups = new Map();
  for (const p of device.ports || []) {
    if (!p.channelGroup) continue;
    if (!groups.has(p.channelGroup)) groups.set(p.channelGroup, []);
    groups.get(p.channelGroup).push(p);
  }
  if (!groups.size) return 'EtherChannel is not configured on this switch. (interface <port> → channel-group <1-48> mode active)';
  const lines = ['Flags:  D - down        P - in port-channel     I - stand-alone     s - suspended', ''];
  for (const gid of [...groups.keys()].sort((a, b) => a - b)) {
    const members = groups.get(gid);
    const mode = members[0].lacpMode || 'active';
    const proto = mode === 'on' ? 'Static' : 'LACP';
    lines.push(`Group  Port-channel  Protocol    Ports`);
    lines.push(`------+-------------+-----------+-----------------------------------------------`);
    const memberStr = members.map(p => {
      const link = p.linkId ? state.links.find(l => l.id === p.linkId) : null;
      const flag = link ? 'P' : 'D';
      return `${flag}${p.short}(${mode === 'on' ? 'e' : 'e'})`;
    }).join('  ');
    lines.push(`${String(gid).padEnd(6)}  Po${gid}          ${proto.padEnd(10)}${memberStr}`);
  }
  return lines.join('\n');
}

function showSpanningTreeText(state, device, vlanId) {
  if (device.spanningTree?.enabled === false) return 'Spanning-tree is disabled on this switch';
  const switches = state.devices.filter(d => d.type === 'switch' && d.spanningTree?.enabled !== false);
  const root = [...switches].sort((a, b) => (Number(a.spanningTree?.priority ?? 32768) - Number(b.spanningTree?.priority ?? 32768)) || String(a.mac).localeCompare(String(b.mac)))[0] || device;
  const rootPri = Number(root.spanningTree?.priorities?.[vlanId] ?? root.spanningTree?.priority ?? 32768);
  const myPri = Number(device.spanningTree?.priorities?.[vlanId] ?? device.spanningTree?.priority ?? 32768);
  const stp = computeStpState(state, device);
  const lines = [
    `VLAN${String(vlanId ?? device.sviVlan ?? 1).padStart(4, '0')}`,
    `  Spanning tree enabled protocol ${device.spanningTree?.mode === 'rstp' ? 'rstp' : 'ieee'}`,
    `  Root ID    Priority    ${rootPri}`,
    `             Address     ${root.mac}`,
    `  Bridge ID  Priority    ${myPri}`,
    `             Address     ${device.mac}`,
    '  Interfaces:',
  ];
  for (const p of device.ports || []) {
    if (!p.linkId && p.mode !== 'trunk') continue;
    const st = stp.get(p.name) || 'forwarding';
    const isRstp = device.spanningTree?.mode === 'rstp';
    const displayState = isRstp && st === 'blocking' ? 'discarding' : st;
    const role = st === 'blocking' ? 'Altn' : 'Desg';
    lines.push(`  ${p.short.padEnd(10)}${role.padEnd(6)}${displayState.padEnd(13)}${st === 'blocking' ? 'BLK' : 'FWD'}   .${String(p.stpCost || (p.typePrefix === 'gi' ? 4 : 19)).padStart(4)}    ${String(p.stpPriority ?? 128).padStart(3)}   ${p.typePrefix === 'gi' ? 'P2p' : 'Shr'}`);
  }
  return lines.join('\n');
}

function showSwitchArpText(device) {
  const lines = ['Protocol  Address          Age (min)  Hardware Addr   Type  Interface'];
  const cache = device.arpCache || {};
  for (const ip of Object.keys(cache).sort((a, b) => (ipToInt(a) || 0) - (ipToInt(b) || 0))) {
    lines.push(`Internet  ${ip.padEnd(17)}0          ${String(cache[ip]).padEnd(16)}ARPA  Vlan${device.sviVlan ?? 1}`);
  }
  return lines.join('\n');
}

function showSwitchIpBriefText(device) {
  const ip = device.net?.ip || 'unassigned';
  const method = device.net?.ip ? 'manual' : 'unset';
  const status = device.sviShutdown ? 'administratively down' : 'up';
  const protocol = device.sviShutdown ? 'down' : 'up';
  return [
    `${'Interface'.padEnd(23)}${'IP-Address'.padEnd(16)}${'OK?'.padEnd(5)}${'Method'.padEnd(8)}${'Status'.padEnd(22)}Protocol`,
    `${`Vlan${device.sviVlan ?? 1}`.padEnd(23)}${ip.padEnd(16)}${'YES'.padEnd(5)}${method.padEnd(8)}${status.padEnd(22)}${protocol}`,
  ].join('\n');
}

function showSwitchIpRouteText(device) {
  const lines = ['Codes: L - local, C - connected, S - static', '', device.net?.gateway ? `Gateway of last resort is ${device.net.gateway} to network 0.0.0.0` : 'Gateway of last resort is not set', ''];
  if (device.net?.ip && device.net?.mask) {
    lines.push(`C     ${formatPrefix(networkAddress(device.net.ip, device.net.mask), device.net.mask)} is directly connected, Vlan${device.sviVlan ?? 1}`);
    lines.push(`L     ${device.net.ip}/32 is directly connected, Vlan${device.sviVlan ?? 1}`);
  }
  if (device.net?.gateway) lines.push(`S*    0.0.0.0/0 [1/0] via ${device.net.gateway}`);
  return lines.join('\n');
}

function showSwitchVersionText(device) {
  return [
    `Kopolio NetOS Software, KS-3000 Software (KS3000-LITE-M), Version 15.0(2)SE11, RELEASE SOFTWARE (fc3)`,
    'Support: https://kopolio.dev/support',
    `Copyright (c) 2020-2026 Kopolio Systems, Inc.`,
    '',
    `${device.hostname} uptime is 0 days, 0 hours, 8 minutes`,
    'System restarted by power-on',
    'System image file is "flash:ks3000-netos.bin"',
    '',
    `Kopolio KS-3000-24TT-L (PowerPC405) processor (revision R0) with 65536K bytes of memory.`,
    '24 FastEthernet interfaces',
    '2 Gigabit Ethernet interfaces',
    '255K bytes of flash-simulated non-volatile configuration memory.',
    '',
    'Configuration register is 0xF',
  ].join('\n');
}

function executeSwitchInternal(state, device, session, raw, inDo) {
  const prompt = promptFor(device, session);
  const trimmed = raw.trim();
  const pendingRes = consumePending(state, device, session, raw, inDo);
  if (pendingRes) return pendingRes;
  if (!trimmed) return { output: '' };

  const tokens = trimmed.split(/\s+/);
  const orig = tokens;
  const lower = tokens.map(t => t.toLowerCase());
  let cmd = lower[0];

  const qIdx = tokens.indexOf('?');
  if (qIdx >= 0) return { output: helpForContext(device, session, tokens.slice(0, qIdx)) };

  const alias = { en: 'enable', dis: 'disable', conf: 'configure', sh: 'show', int: 'interface', wr: 'write', ex: 'exit' };
  if (alias[cmd]) cmd = alias[cmd];
  if (!alias[lower[0]]) {
    const firstCands = [...new Set([...contextualCandidates(device, session, []).map(c => c.name.toLowerCase()), 'show', 'ping', 'telnet', 'exit', 'end', 'do'])];
    if (!firstCands.includes(cmd)) {
      const r = resolveKeyword(cmd, firstCands);
      if (r.status === 'ok') cmd = r.value;
      else if (r.status === 'ambiguous') return { output: ambiguousMsg(orig[0]) };
    }
  }

  if (cmd === 'do') {
    if (session.mode === 'user') return { output: invalidMsg(raw, orig[0], prompt) };
    const saved = { ...session };
    const res = executeSwitchInternal(state, device, session, orig.slice(1).join(' '), true);
    session.mode = saved.mode; session.ifaceName = saved.ifaceName; session.vlanId = saved.vlanId;
    return res;
  }
  if (cmd === 'end') {
    if (['global', 'iface', 'vlan'].includes(session.mode)) {
      session.mode = 'priv'; session.ifaceName = null; session.vlanId = null;
      return { output: '' };
    }
    return { output: invalidMsg(raw, orig[0], prompt) };
  }
  if (cmd === 'exit' || cmd === 'logout') {
    if (session.mode === 'iface' || session.mode === 'vlan') {
      session.mode = 'global'; session.ifaceName = null; session.vlanId = null;
    } else if (session.mode === 'global') session.mode = 'priv';
    else if (session.mode === 'priv') session.mode = 'user';
    else if (session.mode === 'user') return { output: `${device.hostname} — connection closed.` };
    return { output: '' };
  }
  if (cmd === 'enable') {
    if (lower[1] === 'secret' || lower[1] === 'password') {
      if (session.mode !== 'global') return { output: invalidMsg(raw, orig[0], prompt) };
      device.enableSecret = orig.slice(2).join(' ');
      return { output: '' };
    }
    if (session.mode === 'user') session.mode = 'priv';
    return { output: '' };
  }
  if (cmd === 'disable') {
    if (session.mode === 'priv') session.mode = 'user';
    return { output: '' };
  }
  if (cmd === 'terminal') return { output: '' };
  if (cmd === 'configure') {
    if (session.mode !== 'priv') return { output: invalidMsg(raw, orig[0], prompt) };
    if (!lower[1]) return { output: '% Incomplete command.' };
    if (lower[1] === 'terminal' || lower[1] === 't') { session.mode = 'global'; return { output: 'Enter configuration commands, one per line.  End with CNTL/Z.' }; }
    return { output: invalidMsg(raw, orig[1], prompt) };
  }
  if (cmd === 'hostname') {
    if (session.mode !== 'global') return { output: invalidMsg(raw, orig[0], prompt) };
    if (!orig[1]) return { output: '% Incomplete command.' };
    device.hostname = orig[1];
    device.label = orig[1];
    return { output: '' };
  }
  if (cmd === 'interface') {
    if (session.mode !== 'global') return { output: invalidMsg(raw, orig[0], prompt) };
    if (!orig[1]) return { output: '% Incomplete command.' };
    if (/^vlan\d+$/i.test(orig[1])) {
      const vid = parseInt(orig[1].replace(/[^0-9]/g, ''), 10);
      ensureSwitchVlan(device, vid);
      session.mode = 'iface'; session.ifaceName = `Vlan${vid}`;
      if (vid === 1) device.sviVlan = 1;
      return { output: '' };
    }
    const port = resolveSwitchPort(device, orig[1]);
    if (!port) return { output: `% Invalid interface type and/or assigned "interface" error.` };
    session.mode = 'iface'; session.ifaceName = port.name;
    return { output: '' };
  }
  if (cmd === 'vlan') {
    if (session.mode !== 'global') return { output: invalidMsg(raw, orig[0], prompt) };
    const id = parseInt(orig[1], 10);
    if (!Number.isFinite(id) || id < 1 || id > 4094) return { output: '% Incomplete command.' };
    ensureSwitchVlan(device, id);
    session.mode = 'vlan'; session.vlanId = id;
    return { output: '' };
  }

  if (cmd === 'show') {
    if (!lower[1]) return { output: '% Incomplete command.' };
    const subs = SWITCH_SHOW_SUBS.map(s => s.name);
    const r1 = resolveKeyword(lower[1], subs);
    if (r1.status === 'ambiguous') return { output: ambiguousMsg(orig[1]) };
    if (r1.status !== 'ok') return { output: invalidMsg(raw, orig[1], prompt) };
    const sub = r1.value;
    const extractBlock = (text, ifaceName) => {
      const lines = text.split('\n');
      const start = lines.findIndex(l => l === `interface ${ifaceName}`);
      if (start < 0) return `% Interface ${ifaceName} not found`;
      const out = [lines[start]];
      for (let i = start + 1; i < lines.length; i++) {
        if (lines[i] === '!') break;
        out.push(lines[i]);
      }
      return out.join('\n');
    };
    if (sub === 'running-config' || sub === 'startup-config') {
      const isStartup = sub === 'startup-config';
      if (isStartup && !device.startup) return { output: '% No startup-config present\n(write memory or copy running-config startup-config to save)' };
      const text = renderSwitchRunningConfig(device, isStartup ? device.startup : undefined);
      const rIface = lower[2] ? resolveKeyword(lower[2], ['interface']) : null;
      if (rIface?.status === 'ok' && orig[3]) {
        const name = /^vlan\d+$/i.test(orig[3]) ? `Vlan${orig[3].replace(/[^0-9]/g, '')}` : resolveSwitchPort(device, orig[3])?.name;
        if (!name) return { output: `% Invalid interface type and/or assigned "interface" error.` };
        return { output: extractBlock(text, name) };
      }
      return { output: text };
    }
    if (sub === 'version') return { output: showSwitchVersionText(device) };
    if (sub === 'history') return { output: session.history.map((h, i) => `  ${i + 1}  ${h}`).join('\n') || '(no history)' };
    if (sub === 'arp') return { output: showSwitchArpText(device) };
    if (sub === 'mac-address-table') {
      let filter = null;
      let address = null;
      const rf = lower[2] ? resolveKeyword(lower[2], ['address', 'dynamic', 'static']) : null;
      if (rf?.status === 'ok') {
        if (rf.value === 'address') address = orig[3] || null;
        else filter = rf.value;
      }
      return { output: showSwitchMacTable(device, filter, address) };
    }
    if (sub === 'vlan') {
      if (orig[2]) {
        // show vlan [id|name] | brief
        if (lower[2] === 'brief') return { output: showVlanBriefText(device) };
        return { output: showVlanDetailText(device, orig[2]) };
      }
      return { output: showVlanBriefText(device) };
    }
    if (sub === 'interfaces') {
      if (lower[2] === 'status') return { output: showSwitchInterfacesStatusText(state, device) };
      if (lower[2] === 'trunk') return { output: showSwitchInterfacesTrunkText(device) };
      if (orig[2]) {
        const port = resolveSwitchPort(device, orig[2]);
        if (!port) return { output: `% Invalid interface type and/or assigned "interface" error.` };
        return { output: showSwitchInterfaceDetailText(state, device, port) };
      }
      return { output: (device.ports || []).map(p => showSwitchInterfaceDetailText(state, device, p)).join('\n') };
    }
    if (sub === 'ntp') return { output: showNtpStatusText(device) };
    if (sub === 'clock') {
      const d = clockNowFor(device);
      const pad = (n) => String(n).padStart(2, '0');
      return { output: `*${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${String(d.getMilliseconds()).padStart(3, '0')} UTC ${d.toUTCString().slice(0, 16)}` };
    }
    if (sub === 'ip') {
      if (!lower[2]) return { output: '% Incomplete command.' };
      const r2 = resolveKeyword(lower[2], ['arp', 'interface', 'route']);
      if (r2.status === 'ambiguous') return { output: ambiguousMsg(orig[2]) };
      if (r2.status !== 'ok') return { output: invalidMsg(raw, orig[2], prompt) };
      if (r2.value === 'arp') return { output: showSwitchArpText(device) };
      if (r2.value === 'route') return { output: showSwitchIpRouteText(device) };
      return { output: showSwitchIpBriefText(device) };
    }
    if (sub === 'etherchannel') return { output: showEtherChannelText(state, device) };
    if (sub === 'spanning-tree') {
      let vlanId = null;
      if (lower[2] === 'vlan' && orig[3]) vlanId = parseInt(orig[3], 10);
      else if (orig[2] && /^\d+$/.test(orig[2])) vlanId = parseInt(orig[2], 10);
      return { output: showSpanningTreeText(state, device, vlanId) };
    }
    return { output: invalidMsg(raw, orig[1], prompt) };
  }

  if (cmd === 'ping') {
    if (!orig[1]) {
      session.pending = { type: 'ping', step: 0, answers: {} };
      return { output: '' };
    }
    return runPingCommand(state, device, orig[1], 5, 100);
  }
  if (cmd === 'telnet') {
    if (!orig[1]) return { output: '% Incomplete command.' };
    const dst = resolveTargetIP(state, device, orig[1]);
    if (!dst) return { output: `% Unknown host or invalid IP address: ${orig[1]}` };
    const trace = tcpConnect(state, device.id, dst, 23, 49152);
    const prefix = [`Trying ${dst}...`];
    const suffix = trace.success ? [`Escape sequence is 'Ctrl-^X'.`, `[Connected to ${dst}]`] : [trace.reason === 'tcp-rst' ? '% Connection refused by remote host' : '% Connection timed out; destination host unreachable'];
    return { output: [...prefix, ...suffix].join('\n'), meta: { pingInfo: { prefix, suffix, trace, dstIP: dst } } };
  }
  if (cmd === 'traceroute') {
    if (!orig[1]) return { output: 'Usage: traceroute <A.B.C.D>' };
    const dst = resolveTargetIP(state, device, orig[1]);
    if (!dst) return { output: `% Unknown host or invalid IP address: ${orig[1]}` };
    const tr = tracerouteTrace(state, device.id, dst, 15);
    const animTrace = pingTrace(state, device.id, dst);
    const prefix = ['Type escape sequence to abort.', `Tracing the route to ${dst}`, ''];
    const suffix = tr.hops.map(h => h.status === 'timeout' ? `  ${h.ttl}  * * *` : `  ${h.ttl}  ${h.ip}  1 msec`);
    return { output: [...prefix, ...suffix].join('\n'), meta: { traceInfo: { prefix, suffix, trace: animTrace, dstIP: dst } } };
  }

  if (cmd === 'copy') {
    if (session.mode === 'user') return { output: invalidMsg(raw, orig[0], prompt) };
    if (!lower[1] || !lower[2]) return { output: '% Incomplete command.' };
    const fileCands = ['flash', 'running-config', 'startup-config', 'tftp'];
    const srcR = resolveKeyword(lower[1], fileCands);
    const dstR = resolveKeyword(lower[2], fileCands);
    if (srcR.status === 'ambiguous') return { output: ambiguousMsg(orig[1]) };
    if (dstR.status === 'ambiguous') return { output: ambiguousMsg(orig[2]) };
    if (srcR.status !== 'ok') return { output: invalidMsg(raw, orig[1], prompt) };
    if (dstR.status !== 'ok') return { output: invalidMsg(raw, orig[2], prompt) };
    if (srcR.value === 'running-config' && dstR.value === 'startup-config') {
      saveSwitchStartupConfig(device);
      return { output: 'Building configuration...\n[OK]' };
    }
    if (srcR.value === 'startup-config' && dstR.value === 'running-config') {
      if (!device.startup) return { output: '% startup-config not present' };
      applySwitchSnapshot(device, device.startup);
      return { output: 'Building configuration...\n[OK]' };
    }
    return { output: `% Copy from ${srcR.value} to ${dstR.value} is not supported in this simulator` };
  }
  if (cmd === 'write') {
    if (session.mode === 'user') return { output: invalidMsg(raw, orig[0], prompt) };
    saveSwitchStartupConfig(device);
    return { output: 'Building configuration...\n[OK]' };
  }
  if (cmd === 'erase') {
    if (session.mode !== 'priv') return { output: invalidMsg(raw, orig[0], prompt) };
    const r = lower[1] ? resolveKeyword(lower[1], ['nvram:', 'startup-config']) : null;
    if (!lower[1]) return { output: '% Incomplete command.' };
    if (r.status !== 'ok') return { output: invalidMsg(raw, orig[1], prompt) };
    session.pending = { type: 'erase' };
    return { output: 'Erasing the nvram filesystem will erase all configuration files!  Continue?' };
  }
  if (cmd === 'reload') {
    if (session.mode !== 'priv') return { output: invalidMsg(raw, orig[0], prompt) };
    session.pending = { type: 'reload' };
    return { output: 'Proceed with reload?' };
  }
  if (cmd === 'clock') {
    if (session.mode !== 'priv') return { output: invalidMsg(raw, orig[0], prompt) };
    return handleClockSet(device, orig, lower, raw, prompt);
  }
  if (cmd === 'clear') {
    const r = lower[1] ? resolveKeyword(lower[1], ['arp', 'counters', 'mac-address-table']) : null;
    if (r?.status === 'ok') {
      if (r.value === 'arp') device.arpCache = {};
      if (r.value === 'mac-address-table') device.macTable = {};
    }
    return { output: '' };
  }

  if (cmd === 'ntp') {
    if (session.mode !== 'global') return { output: invalidMsg(raw, orig[0], prompt) };
    return handleNtpCommand(state, device, orig, lower, raw, prompt);
  }

  // ---- no 명령 (스위치) ----
  if (cmd === 'no') {
    let second = lower[1];
    if (!second) return { output: '% Incomplete command.' };
    {
      const normNo = normalizeNoSecond(device, session, lower);
      if (normNo.ambiguous) return { output: ambiguousMsg(orig[1]) };
      second = normNo.second;
    }
    if (session.mode === 'iface') {
      if (session.ifaceName === 'Vlan1') {
        if (second === 'shutdown') { device.sviShutdown = false; return { output: '' }; }
        if (second === 'ip' && lower[2] === 'address') { device.net.ip = ''; device.net.mask = ''; return { output: '' }; }
        return { output: invalidMsg(raw, orig[1], prompt) };
      }
      const port = getSwitchPort(device, session.ifaceName);
      if (!port) return { output: invalidMsg(raw, orig[0], prompt) };
      if (second === 'shutdown') { port.shutdown = false; return { output: '' }; }
      if (second === 'description') { port.description = ''; return { output: '' }; }
      if (second === 'duplex') { port.duplex = ''; return { output: '' }; }
      if (second === 'speed') { port.speed = ''; return { output: '' }; }
      if (second === 'mtu') { port.mtu = ''; return { output: '' }; }
      if (second === 'channel-group') { port.channelGroup = 0; port.lacpMode = ''; return { output: '' }; }
      if (second === 'spanning-tree') {
        if (lower[2] === 'portfast') port.portfast = false;
        else if (lower[2] === 'cost') port.stpCost = null;
        else if (lower[2] === 'port-priority') port.stpPriority = null;
        else return { output: invalidMsg(raw, orig[2] || orig[1], prompt) };
        return { output: '' };
      }
      if (second === 'switchport') {
        const r3 = lower[2] ? resolveKeyword(lower[2], ['access', 'mode', 'port-security', 'trunk']) : null;
        if (r3?.status === 'ok' && r3.value === 'port-security') { port.portSecurity = null; return { output: '' }; }
        if (r3?.status === 'ok' && r3.value === 'access') { port.accessVlan = 1; return { output: '' }; }
        if (r3?.status === 'ok' && r3.value === 'trunk') { port.allowedVlans = 'all'; port.nativeVlan = 1; return { output: '' }; }
        port.mode = 'access'; port.accessVlan = 1; port.allowedVlans = 'all'; port.nativeVlan = 1;
        return { output: '' };
      }
      return { output: invalidMsg(raw, orig[1], prompt) };
    }
    if (session.mode === 'global') {
      if (second === 'hostname') {
        device.hostname = device._defaultHostname || device.hostname;
        device.label = device.hostname;
        return { output: '' };
      }
      if (second === 'vlan') {
        const id = parseInt(orig[2], 10);
        if (Number.isFinite(id) && id !== 1) {
          device.vlans = (device.vlans || []).filter(v => v.id !== id);
          for (const p of device.ports || []) {
            if (Number(p.accessVlan) === id) p.accessVlan = 1;
            if (Array.isArray(p.allowedVlans)) p.allowedVlans = p.allowedVlans.filter(v => v !== id);
          }
        }
        return { output: '' };
      }
      if (second === 'enable') { device.enableSecret = ''; return { output: '' }; }
      if (second === 'ntp') {
        if (lower[2] === 'server') {
          const ip = resolveTargetIP(state, device, orig[3]);
          device.ntpServers = (device.ntpServers || []).filter(x => x !== ip && x !== orig[3]);
          return { output: '' };
        }
        if (lower[2] === 'master') { delete device.ntpMaster; return { output: '' }; }
        return { output: invalidMsg(raw, orig[1], prompt) };
      }
      if (second === 'ip') {
        if (lower[2] === 'default-gateway') { device.net.gateway = ''; return { output: '' }; }
        if (lower[2] === 'domain-lookup') { device.domainLookup = true; return { output: '' }; }
        return { output: invalidMsg(raw, orig[1], prompt) };
      }
      if (second === 'spanning-tree') {
        if (lower[2] === 'vlan') {
          const id = orig[3];
          if (device.spanningTree?.priorities) delete device.spanningTree.priorities[id];
        } else if (lower[2] === 'mode') device.spanningTree.mode = 'pvst';
        else device.spanningTree.priority = 32768;
        return { output: '' };
      }
      return { output: invalidMsg(raw, orig[1], prompt) };
    }
    if (session.mode === 'vlan') {
      const vlan = (device.vlans || []).find(v => v.id === session.vlanId);
      if (second === 'name' && vlan) { vlan.name = `VLAN${vlan.id}`; return { output: '' }; }
      if (second === 'state' && vlan) { vlan.state = 'active'; return { output: '' }; }
      return { output: invalidMsg(raw, orig[1], prompt) };
    }
    return { output: invalidMsg(raw, orig[0], prompt) };
  }

  // ---- 인터페이스 서브모드 (스위치 포트 /Now Vlan SVI) ----
  if (session.mode === 'iface') {
    if (session.ifaceName === 'Vlan1') {
      if (cmd === 'shutdown') { device.sviShutdown = true; return { output: '' }; }
      if (cmd === 'description') return { output: '' };
      if (cmd === 'ip') {
        if (lower[1] === 'address') {
          if (!orig[2] || !orig[3]) return { output: '% Incomplete command.' };
          if (!isValidIP(orig[2])) return { output: invalidMsg(raw, orig[2], prompt) };
          if (!isValidMask(orig[3])) return { output: `% Bad mask ${orig[3]} for address ${orig[2]}` };
          if (!device.net) device.net = { ip: '', mask: '', gateway: '' };
          device.net.ip = orig[2]; device.net.mask = orig[3];
          return { output: '' };
        }
        return { output: invalidMsg(raw, orig[1] || orig[0], prompt) };
      }
      return { output: invalidMsg(raw, orig[0], prompt) };
    }
    const port = getSwitchPort(device, session.ifaceName);
    if (!port) { session.mode = 'global'; return { output: invalidMsg(raw, orig[0], prompt) }; }
    if (cmd === 'shutdown') { port.shutdown = true; return { output: '' }; }
    if (cmd === 'description') { port.description = orig.slice(1).join(' '); return { output: '' }; }
    if (cmd === 'duplex') {
      const r = lower[1] ? resolveKeyword(lower[1], ['auto', 'full', 'half']) : null;
      if (!lower[1]) return { output: '% Incomplete command.' };
      if (r.status === 'ambiguous') return { output: ambiguousMsg(orig[1]) };
      if (r.status !== 'ok') return { output: invalidMsg(raw, orig[1], prompt) };
      port.duplex = r.value; return { output: '' };
    }
    if (cmd === 'speed') {
      const v = orig[1] ? String(parseInt(orig[1], 10)) : '';
      if (!v || v === 'NaN') return { output: '% Incomplete command.' };
      port.speed = v; return { output: '' };
    }
    if (cmd === 'mtu') {
      const v = parseInt(orig[1], 10);
      if (!Number.isFinite(v)) return { output: '% Incomplete command.' };
      port.mtu = String(v); return { output: '' };
    }
    if (cmd === 'switchport') {
      if (!lower[1]) return { output: '% Incomplete command.' };
      const r2 = resolveKeyword(lower[1], ['access', 'mode', 'nonegotiate', 'port-security', 'trunk']);
      if (r2.status === 'ambiguous') return { output: ambiguousMsg(orig[1]) };
      if (r2.status !== 'ok') return { output: invalidMsg(raw, orig[1], prompt) };
      if (r2.value === 'mode') {
        const r3 = lower[2] ? resolveKeyword(lower[2], ['access', 'dynamic', 'trunk']) : null;
        if (!lower[2]) return { output: '% Incomplete command.' };
        if (r3.status === 'ambiguous') return { output: ambiguousMsg(orig[2]) };
        if (r3.status !== 'ok') return { output: invalidMsg(raw, orig[2], prompt) };
        port.mode = r3.value;
        return { output: '' };
      }
      if (r2.value === 'access') {
        if (lower[2] !== 'vlan') return { output: invalidMsg(raw, orig[2] || orig[1], prompt) };
        const id = parseInt(orig[3], 10);
        if (!Number.isFinite(id)) return { output: '% Incomplete command.' };
        ensureSwitchVlan(device, id);
        port.accessVlan = id;
        if (port.mode === 'dynamic') port.mode = 'access';
        return { output: '' };
      }
      if (r2.value === 'trunk') {
        const r3 = lower[2] ? resolveKeyword(lower[2], ['allowed', 'native']) : null;
        if (!lower[2]) return { output: '% Incomplete command.' };
        if (r3.status !== 'ok') return { output: invalidMsg(raw, orig[2], prompt) };
        if (r3.value === 'native') {
          if (lower[3] !== 'vlan' || !orig[4]) return { output: '% Incomplete command.' };
          const id = parseInt(orig[4], 10);
          if (!Number.isFinite(id)) return { output: '% Incomplete command.' };
          ensureSwitchVlan(device, id);
          port.nativeVlan = id;
          return { output: '' };
        }
        // allowed vlan [add|remove|all|none] <list>
        if (lower[3] !== 'vlan') return { output: '% Incomplete command.' };
        const op = lower[4] ? resolveKeyword(lower[4], ['add', 'all', 'none', 'remove']) : null;
        if (lower[4] === 'all') { port.allowedVlans = 'all'; return { output: '' }; }
        if (lower[4] === 'none') { port.allowedVlans = []; return { output: '' }; }
        let action = 'replace';
        let listStart = 4;
        if (op?.status === 'ok' && (op.value === 'add' || op.value === 'remove')) { action = op.value; listStart = 5; }
        const list = parseVlanListString(orig.slice(listStart).join(' '));
        if (!list.length && action === 'replace') return { output: '% Incomplete command.' };
        if (action === 'replace') port.allowedVlans = list;
        else {
          const current = port.allowedVlans === 'all' ? (device.vlans || []).map(v => v.id) : [...(port.allowedVlans || [])];
          port.allowedVlans = action === 'add'
            ? [...new Set([...current, ...list])].sort((a, b) => a - b)
            : current.filter(v => !list.includes(v));
        }
        return { output: '' };
      }
      if (r2.value === 'port-security') {
        if (!port.portSecurity) port.portSecurity = { enabled: false, maximum: 2, violation: 'shutdown', macs: [] };
        const sec = port.portSecurity;
        if (!orig[2]) { sec.enabled = true; return { output: '' }; }
        const r3 = resolveKeyword(lower[2], ['aging', 'mac-address', 'maximum', 'violation']);
        if (r3.status === 'ambiguous') return { output: ambiguousMsg(orig[2]) };
        if (r3.status !== 'ok') return { output: invalidMsg(raw, orig[2], prompt) };
        if (r3.value === 'maximum') {
          const v = parseInt(orig[3], 10);
          if (!Number.isFinite(v)) return { output: '% Incomplete command.' };
          sec.maximum = v;
        } else if (r3.value === 'violation') {
          const rv = lower[3] ? resolveKeyword(lower[3], ['protect', 'restrict', 'shutdown']) : null;
          if (rv?.status !== 'ok') return { output: invalidMsg(raw, orig[3] || orig[2], prompt) };
          sec.violation = rv.value;
        } else if (r3.value === 'mac-address') {
          if (!orig[3]) return { output: '% Incomplete command.' };
          if (!sec.macs.includes(orig[3].toUpperCase())) sec.macs.push(orig[3].toUpperCase());
        }
        sec.enabled = true;
        return { output: '' };
      }
      if (r2.value === 'nonegotiate') return { output: '' };
      return { output: invalidMsg(raw, orig[1], prompt) };
    }
    if (cmd === 'channel-group') {
      const gid = parseInt(orig[1], 10);
      if (!Number.isFinite(gid) || gid < 1 || gid > 48) return { output: '% Incomplete command.' };
      let mode = 'active';
      const modeIdx = lower[2] === 'mode' ? 3 : 2;
      const modeTok = lower[modeIdx];
      if (modeTok) {
        const rm = resolveKeyword(modeTok, ['active', 'passive', 'on', 'desirable', 'auto']);
        if (rm.status === 'ambiguous') return { output: ambiguousMsg(orig[modeIdx]) };
        if (rm.status !== 'ok') return { output: invalidMsg(raw, orig[modeIdx], prompt) };
        mode = rm.value === 'desirable' ? 'active' : rm.value === 'auto' ? 'passive' : rm.value;
      }
      port.channelGroup = gid;
      port.lacpMode = mode;
      return { output: '' };
    }
    if (cmd === 'spanning-tree') {
      const r2 = lower[1] ? resolveKeyword(lower[1], ['bpduguard', 'cost', 'port-priority', 'portfast']) : null;
      if (!lower[1]) return { output: '% Incomplete command.' };
      if (r2.status === 'ambiguous') return { output: ambiguousMsg(orig[1]) };
      if (r2.status !== 'ok') return { output: invalidMsg(raw, orig[1], prompt) };
      if (r2.value === 'portfast') port.portfast = true;
      else if (r2.value === 'cost') {
        const v = parseInt(orig[2], 10);
        if (!Number.isFinite(v)) return { output: '% Incomplete command.' };
        port.stpCost = v;
      } else if (r2.value === 'port-priority') {
        const v = parseInt(orig[2], 10);
        if (!Number.isFinite(v)) return { output: '% Incomplete command.' };
        port.stpPriority = v;
      }
      return { output: '' };
    }
    if (cmd === 'ip') return { output: invalidMsg(raw, orig[1] || orig[0], prompt) };
    return { output: invalidMsg(raw, orig[0], prompt) };
  }

  // ---- VLAN 서브모드 ----
  if (session.mode === 'vlan') {
    const vlan = (device.vlans || []).find(v => v.id === session.vlanId);
    if (!vlan) { session.mode = 'global'; return { output: invalidMsg(raw, orig[0], prompt) }; }
    if (cmd === 'name') { vlan.name = orig.slice(1).join(' '); return { output: '' }; }
    if (cmd === 'state') {
      const r = lower[1] ? resolveKeyword(lower[1], ['active', 'suspend']) : null;
      if (r?.status !== 'ok') return { output: invalidMsg(raw, orig[1] || orig[0], prompt) };
      vlan.state = r.value;
      return { output: '' };
    }
    return { output: invalidMsg(raw, orig[0], prompt) };
  }

  // ---- 전역 모드 (스위치) ----
  if (session.mode === 'global') {
    if (cmd === 'ip') {
      if (!lower[1]) return { output: '% Incomplete command.' };
      const ri = resolveKeyword(lower[1], ['default-gateway', 'domain-lookup', 'name-server']);
      if (ri.status === 'ambiguous') return { output: ambiguousMsg(orig[1]) };
      if (ri.status !== 'ok') return { output: invalidMsg(raw, orig[1], prompt) };
      if (ri.value === 'default-gateway') {
        if (!isValidIP(orig[2] || '')) return { output: '% Incomplete command.' };
        if (!device.net) device.net = { ip: '', mask: '', gateway: '' };
        device.net.gateway = orig[2];
        return { output: '' };
      }
      if (ri.value === 'domain-lookup') { device.domainLookup = true; return { output: '' }; }
      if (ri.value === 'name-server') {
        if (!isValidIP(orig[2] || '')) return { output: '% Incomplete command.' };
        if (!Array.isArray(device.dnsServers)) device.dnsServers = [];
        if (!device.dnsServers.includes(orig[2])) device.dnsServers.push(orig[2]);
        return { output: '' };
      }
      return { output: invalidMsg(raw, orig[1], prompt) };
    }
    if (cmd === 'mac') {
      if (lower[1] !== 'address-table') return { output: invalidMsg(raw, orig[1] || orig[0], prompt) };
      if (lower[2] === 'notification') return { output: '' };
      if (lower[2] !== 'static') return { output: invalidMsg(raw, orig[2] || orig[1], prompt) };
      const mac = orig[3];
      const vlanIdx = lower.indexOf('vlan');
      const ifaceIdx = lower.indexOf('interface');
      const vlanId = vlanIdx >= 0 ? parseInt(orig[vlanIdx + 1], 10) : 1;
      const port = ifaceIdx >= 0 ? resolveSwitchPort(device, orig[ifaceIdx + 1]) : null;
      if (!mac || !Number.isFinite(vlanId) || !port) return { output: '% Incomplete command.' };
      if (!Array.isArray(device.macStatic)) device.macStatic = [];
      const ex = device.macStatic.find(e => e.mac.toUpperCase() === mac.toUpperCase() && e.vlan === vlanId);
      if (ex) ex.portName = port.name;
      else device.macStatic.push({ mac: mac.toUpperCase(), vlan: vlanId, portName: port.name });
      return { output: '' };
    }
    if (cmd === 'spanning-tree') {
      if (!device.spanningTree) device.spanningTree = { enabled: true, mode: 'pvst', priority: 32768, priorities: {} };
      if (lower[1] === 'mode') {
        const r = lower[2] ? resolveKeyword(lower[2], ['mst', 'pvst', 'rapid-pvst', 'rstp']) : null;
        if (r?.status !== 'ok') return { output: invalidMsg(raw, orig[2] || orig[1], prompt) };
        device.spanningTree.mode = r.value === 'rapid-pvst' ? 'rstp' : r.value;
        return { output: '' };
      }
      const r = lower[1] ? resolveKeyword(lower[1], ['vlan']) : null;
      if (r?.status === 'ok') {
        const id = parseInt(orig[2], 10);
        const pi = lower.indexOf('priority');
        if (!Number.isFinite(id) || pi < 0) return { output: '% Incomplete command.' };
        const pri = parseInt(orig[pi + 1], 10);
        if (!Number.isFinite(pri)) return { output: '% Incomplete command.' };
        if (!device.spanningTree.priorities) device.spanningTree.priorities = {};
        device.spanningTree.priorities[id] = pri;
        return { output: '' };
      }
      if (lower[1] === 'priority') {
        const pri = parseInt(orig[2], 10);
        if (Number.isFinite(pri)) device.spanningTree.priority = pri;
        return { output: '' };
      }
      return { output: invalidMsg(raw, orig[1] || orig[0], prompt) };
    }
    return { output: invalidMsg(raw, orig[0], prompt) };
  }

  return { output: invalidMsg(raw, orig[0], prompt) };
}

// ---------------- L3 스위치(KS-9000) CLI ----------------
function ensureSvi(device, vlan) {
  if (!Array.isArray(device.svis)) device.svis = [];
  let svi = device.svis.find(s => s.vlan === Number(vlan));
  if (!svi) {
    svi = { vlan: Number(vlan), ip: '', mask: '', shutdown: true, ospf: null, aclIn: '', aclOut: '', natRole: '', helperAddress: '' };
    device.svis.push(svi);
  }
  ensureSwitchVlan(device, Number(vlan));
  return svi;
}

function snapshotL3Config(device) {
  return JSON.parse(JSON.stringify({
    hostname: device.hostname,
    ports: (device.ports || []).map(p => { const c = { ...p }; delete c.linkId; return c; }),
    vlans: device.vlans || [],
    svis: device.svis || [],
    spanningTree: device.spanningTree,
    macStatic: device.macStatic || [],
    ipRouting: device.ipRouting,
    net: device.net,
    staticRoutes: device.staticRoutes || [],
    rip: device.rip, ospf: device.ospf, eigrp: device.eigrp, bgp: device.bgp,
    acls: device.acls || [], ipHosts: device.ipHosts || [], natRules: device.natRules || [],
    domainLookup: device.domainLookup, classless: device.classless,
    enableSecret: device.enableSecret || '', bannerMotd: device.bannerMotd || '',
    debug: device.debug || [],
    ntpServers: device.ntpServers || [],
    ntpMaster: device.ntpMaster || 0, lineVty: device.lineVty || null,
    dnsServers: device.dnsServers || [], usernames: device.usernames || [],
  }));
}

export function saveL3StartupConfig(device) {
  device.startup = snapshotL3Config(device);
}

export function applyL3Snapshot(device, snap) {
  if (!snap) return false;
  device.hostname = snap.hostname;
  device.label = snap.hostname;
  for (const sp of snap.ports || []) {
    const port = getSwitchPort(device, sp.name);
    if (!port) continue;
    for (const k of ['mode', 'accessVlan', 'nativeVlan', 'allowedVlans', 'shutdown', 'description', 'duplex', 'speed', 'mtu', 'portfast', 'channelGroup', 'lacpMode', 'stpCost', 'stpPriority', 'portSecurity', 'routedPort', 'ip', 'mask', 'ospf', 'aclIn', 'aclOut', 'natRole', 'helperAddress']) {
      if (sp[k] !== undefined) port[k] = sp[k];
    }
  }
  device.vlans = JSON.parse(JSON.stringify(snap.vlans || [{ id: 1, name: 'default', state: 'active' }]));
  device.svis = JSON.parse(JSON.stringify(snap.svis || []));
  if (snap.spanningTree) device.spanningTree = JSON.parse(JSON.stringify(snap.spanningTree));
  device.macStatic = JSON.parse(JSON.stringify(snap.macStatic || []));
  device.ipRouting = snap.ipRouting !== false;
  if (snap.net) device.net = JSON.parse(JSON.stringify(snap.net));
  device.staticRoutes = JSON.parse(JSON.stringify(snap.staticRoutes || []));
  if (snap.rip) device.rip = JSON.parse(JSON.stringify(snap.rip));
  if (snap.ospf) device.ospf = JSON.parse(JSON.stringify(snap.ospf));
  if (snap.eigrp) device.eigrp = JSON.parse(JSON.stringify(snap.eigrp));
  if (snap.bgp) device.bgp = JSON.parse(JSON.stringify(snap.bgp));
  device.acls = JSON.parse(JSON.stringify(snap.acls || []));
  device.ipHosts = JSON.parse(JSON.stringify(snap.ipHosts || []));
  device.natRules = JSON.parse(JSON.stringify(snap.natRules || []));
  device.domainLookup = snap.domainLookup !== false;
  device.classless = snap.classless !== false;
  device.enableSecret = snap.enableSecret || '';
  device.bannerMotd = snap.bannerMotd || '';
  device.debug = snap.debug || [];
  device.ntpServers = snap.ntpServers || [];
  device.ntpMaster = snap.ntpMaster || 0;
  device.lineVty = snap.lineVty || null;
  device.dnsServers = snap.dnsServers || [];
  device.ntpServers = snap.ntpServers || [];
  device.ntpMaster = snap.ntpMaster || 0;
  device.usernames = snap.usernames || [];
  return true;
}

export function renderL3RunningConfig(device, cfgOverride) {
  const cfg = cfgOverride || snapshotL3Config(device);
  const lines = ['!', `hostname ${cfg.hostname}`];
  if (cfg.enableSecret) lines.push(`enable secret ${cfg.enableSecret}`);
  for (const u of cfg.usernames || []) lines.push(`username ${u.name}${u.privilege ? ` privilege ${u.privilege}` : ''} password ${u.password}`);
  if (cfg.domainLookup === false) lines.push('no ip domain-lookup');
  if (cfg.classless === false) lines.push('no ip classless');
  lines.push(cfg.ipRouting === false ? 'no ip routing' : 'ip routing');
  if (cfg.bannerMotd) {
    lines.push('banner motd #');
    for (const bl of String(cfg.bannerMotd).split('\n')) lines.push(bl);
    lines.push('#');
  }
  for (const h of cfg.ipHosts || []) lines.push(`ip host ${h.name} ${h.ip}`);
  for (const nip of cfg.ntpServers || []) lines.push(`ntp server ${nip}`);
  if (cfg.ntpMaster) lines.push(`ntp master ${cfg.ntpMaster}`);
  for (const e of cfg.macStatic || []) lines.push(`mac address-table static ${e.mac} vlan ${e.vlan} interface ${e.portName}`);
  const st = cfg.spanningTree || {};
  if (st.mode && st.mode !== 'pvst') lines.push(`spanning-tree mode ${st.mode}`);
  for (const [vid, pri] of Object.entries(st.priorities || {})) lines.push(`spanning-tree vlan ${vid} priority ${pri}`);
  if (st.priority && Number(st.priority) !== 32768 && !Object.keys(st.priorities || {}).length) lines.push(`spanning-tree vlan 1 priority ${st.priority}`);
  lines.push('!');
  for (const port of cfg.ports || []) {
    lines.push(`interface ${port.name}`);
    if (port.description) lines.push(` description ${port.description}`);
    if (port.routedPort) {
      lines.push(' no switchport');
      if (port.ip && port.mask) lines.push(` ip address ${port.ip} ${port.mask}`);
      if (port.ospf) lines.push(` ip ospf ${port.ospf.pid || 1} area ${port.ospf.area}`);
      if (port.aclIn) lines.push(` ip access-group ${port.aclIn} in`);
      if (port.aclOut) lines.push(` ip access-group ${port.aclOut} out`);
      if (port.natRole) lines.push(` ip nat ${port.natRole}`);
      if (port.helperAddress) lines.push(` ip helper-address ${port.helperAddress}`);
    } else {
      if (port.mode === 'trunk') {
        lines.push(' switchport mode trunk');
        if (Number(port.nativeVlan) !== 1) lines.push(` switchport trunk native vlan ${port.nativeVlan}`);
        if (Array.isArray(port.allowedVlans)) lines.push(` switchport trunk allowed vlan ${formatVlanList(port.allowedVlans)}`);
      } else if (Number(port.accessVlan) !== 1) {
        lines.push(` switchport access vlan ${port.accessVlan}`);
      }
      const sec = port.portSecurity;
      if (sec?.enabled) {
        lines.push(' switchport port-security');
        if (sec.maximum && Number(sec.maximum) !== 2) lines.push(` switchport port-security maximum ${sec.maximum}`);
        if (sec.violation && sec.violation !== 'shutdown') lines.push(` switchport port-security violation ${sec.violation}`);
        for (const m of sec.macs || []) lines.push(` switchport port-security mac-address ${m}`);
      }
      if (port.portfast) lines.push(' spanning-tree portfast');
    if (port.channelGroup) lines.push(` channel-group ${port.channelGroup} mode ${port.lacpMode || 'active'}`);
      if (port.stpCost) lines.push(` spanning-tree cost ${port.stpCost}`);
      if (port.stpPriority) lines.push(` spanning-tree port-priority ${port.stpPriority}`);
    }
    if (port.duplex) lines.push(` duplex ${port.duplex}`);
    if (port.speed) lines.push(` speed ${port.speed}`);
    if (port.mtu) lines.push(` mtu ${port.mtu}`);
    lines.push(port.shutdown ? ' shutdown' : ' no shutdown');
    lines.push('!');
  }
  for (const svi of cfg.svis || []) {
    lines.push(`interface Vlan${svi.vlan}`);
    if (svi.ip && svi.mask) lines.push(` ip address ${svi.ip} ${svi.mask}`);
    if (svi.ospf) lines.push(` ip ospf ${svi.ospf.pid || 1} area ${svi.ospf.area}`);
    if (svi.aclIn) lines.push(` ip access-group ${svi.aclIn} in`);
    if (svi.aclOut) lines.push(` ip access-group ${svi.aclOut} out`);
    if (svi.natRole) lines.push(` ip nat ${svi.natRole}`);
    if (svi.helperAddress) lines.push(` ip helper-address ${svi.helperAddress}`);
    lines.push(svi.shutdown ? ' shutdown' : ' no shutdown');
    lines.push('!');
  }
  for (const v of (cfg.vlans || []).filter(x => x.id !== 1)) {
    lines.push(`vlan ${v.id}`);
    if (v.name && v.name !== `VLAN${v.id}`) lines.push(` name ${v.name}`);
    if (v.state && v.state !== 'active') lines.push(` state ${v.state}`);
    lines.push('!');
  }
  for (const acl of cfg.acls || []) {
    if (acl.id !== null && acl.id !== undefined) {
      for (const r of acl.rules || []) lines.push(`access-list ${acl.id} ${formatAclRule(r)}`);
    } else {
      lines.push(`ip access-list ${acl.type} ${acl.name}`);
      for (const r of acl.rules || []) lines.push(` ${formatAclRule(r)}`);
      lines.push('!');
    }
  }
  for (const s of cfg.staticRoutes || []) {
    const target = s.ifaceName || s.nextHop;
    const base = `ip route ${s.network} ${s.mask} ${target}`;
    lines.push(s.ad && s.ad !== 1 ? `${base} ${s.ad}` : base);
  }
  if (cfg.rip?.enabled) {
    lines.push('router rip');
    lines.push(` version ${cfg.rip.version || 2}`);
    for (const n of cfg.rip.networks || []) lines.push(` network ${n}`);
    for (const p of cfg.rip.passiveInterfaces || []) lines.push(` passive-interface ${p}`);
    if (cfg.rip.redistributeStatic) lines.push(' redistribute static');
    if (cfg.rip.defaultInformation) lines.push(' default-information originate');
    if (cfg.rip.timers) lines.push(` timers basic ${cfg.rip.timers.join(' ')}`);
    if (cfg.rip.autoSummary === false) lines.push(' no auto-summary');
    lines.push('!');
  }
  if (cfg.ospf?.enabled) {
    lines.push(`router ospf ${cfg.ospf.pid || 1}`);
    if (cfg.ospf.routerId) lines.push(` router-id ${cfg.ospf.routerId}`);
    for (const n of cfg.ospf.networks || []) lines.push(` network ${n.network} ${n.wildcard} area ${n.area}`);
    for (const p of cfg.ospf.passiveInterfaces || []) lines.push(` passive-interface ${p}`);
    if (cfg.ospf.redistributeStatic) lines.push(' redistribute static');
    if (cfg.ospf.defaultInformation) lines.push(' default-information originate');
    if (cfg.ospf.logAdjacency) lines.push(' log-adjacency-changes');
    lines.push('!');
  }
  if (cfg.eigrp?.enabled) {
    lines.push(`router eigrp ${cfg.eigrp.as || 100}`);
    for (const n of cfg.eigrp.networks || []) lines.push(` network ${n.network} ${n.wildcard}`);
    for (const p of cfg.eigrp.passiveInterfaces || []) lines.push(` passive-interface ${p}`);
    if (cfg.eigrp.redistributeStatic) lines.push(' redistribute static');
    if (cfg.eigrp.defaultInformation) lines.push(' default-information originate');
    lines.push('!');
  }
  if (cfg.bgp?.enabled) {
    lines.push(`router bgp ${cfg.bgp.as || 65001}`);
    for (const nb of cfg.bgp.neighbors || []) lines.push(` neighbor ${nb.ip} remote-as ${nb.remoteAs}`);
    for (const n of cfg.bgp.networks || []) lines.push(` network ${n.network} mask ${n.mask}`);
    if (cfg.bgp.redistributeStatic) lines.push(' redistribute static');
    lines.push('!');
  }
  for (const rule of cfg.natRules || []) {
    if (rule.type === 'static') lines.push(`ip nat inside source static ${rule.local} ${rule.global}`);
    else if (rule.type === 'overload') lines.push(`ip nat inside source list ${rule.list} interface ${rule.ifaceName} overload`);
  }
  if (cfg.net?.gateway) lines.push(`ip default-gateway ${cfg.net.gateway}`);
  for (const ip of cfg.dnsServers || []) lines.push(`ip name-server ${ip}`);
  for (const nip of cfg.ntpServers || []) lines.push(`ntp server ${nip}`);
  if (cfg.ntpMaster) lines.push(`ntp master ${cfg.ntpMaster}`);
  lines.push('line con 0');
  if (cfg.lineVty) {
    lines.push('line vty 0 4');
    if (cfg.lineVty.password) lines.push(` password ${cfg.lineVty.password}`);
    if (cfg.lineVty.transport) lines.push(` transport input ${cfg.lineVty.transport}`);
    if (cfg.lineVty.login !== false) lines.push(' login');
    lines.push('!');
  } else {
    lines.push('line vty 0 4', '!');
  }
  lines.push('end');
  return lines.join('\n');
}

function showL3ArpText(device) {
  const lines = ['Protocol  Address          Age (min)  Hardware Addr   Type  Interface'];
  const cache = device.arpCache || {};
  for (const ip of Object.keys(cache).sort((a, b) => (ipToInt(a) || 0) - (ipToInt(b) || 0))) {
    const iface = l3InterfaceList(device).find(i => i.ip && networkAddress(ip, i.mask) === networkAddress(i.ip, i.mask));
    lines.push(`Internet  ${ip.padEnd(17)}0          ${String(cache[ip]).padEnd(16)}ARPA  ${iface ? iface.short : '-'}`);
  }
  return lines.join('\n');
}

function showL3IpBriefText(state, device) {
  const lines = [`${'Interface'.padEnd(23)}${'IP-Address'.padEnd(16)}${'OK?'.padEnd(5)}${'Method'.padEnd(8)}${'Status'.padEnd(22)}Protocol`];
  for (const p of device.ports || []) {
    if (!p.routedPort) continue;
    const { status, protocol } = switchPortLineProtocol(state, device, p);
    lines.push(`${p.name.padEnd(23)}${(p.ip || 'unassigned').padEnd(16)}${'YES'.padEnd(5)}${(p.ip ? 'manual' : 'unset').padEnd(8)}${status.padEnd(22)}${protocol}`);
  }
  for (const svi of device.svis || []) {
    const status = svi.shutdown ? 'administratively down' : 'up';
    lines.push(`${`Vlan${svi.vlan}`.padEnd(23)}${(svi.ip || 'unassigned').padEnd(16)}${'YES'.padEnd(5)}${(svi.ip ? 'manual' : 'unset').padEnd(8)}${status.padEnd(22)}${svi.shutdown ? 'down' : 'up'}`);
  }
  return lines.join('\n');
}

function showL3RoutedDetailText(state, device, port) {
  const { status, protocol } = switchPortLineProtocol(state, device, port);
  const lines = [`${port.name} is ${status}, line protocol is ${protocol}`];
  if (port.description) lines.push(`  Description: ${port.description}`);
  lines.push(`  Hardware is Gigabit Ethernet, address is ${device.mac}`);
  if (port.ip) lines.push(`  Internet address is ${port.ip}/${maskToPrefix(port.mask)}`);
  lines.push('  Routed Port (no switchport)');
  if (port.aclIn) lines.push(`  Inbound access list is ${port.aclIn}`);
  if (port.aclOut) lines.push(`  Outbound access list is ${port.aclOut}`);
  if (port.natRole) lines.push(`  NAT ${port.natRole}`);
  if (port.helperAddress) lines.push(`  Helper address is ${port.helperAddress} (DHCP relay)`);
  lines.push('  reliability 255/255, txload 1/255, rxload 1/255');
  lines.push('!');
  return lines.join('\n');
}

function l3EndpointForShow(device, ifaceName) {
  if (device.type === 'router') {
    const i = getInterface(device, ifaceName);
    return i ? { ip: i.ip || '', name: i.name, short: i.short, ospfIface: i, rawName: i.name } : null;
  }
  if (device.type === 'l3switch') {
    const port = getSwitchPort(device, ifaceName);
    if (!port) return null;
    if (port.routedPort) return { ip: port.ip || '', name: port.name, short: port.short, ospfIface: port, rawName: port.name };
    const vlan = port.mode === 'trunk' ? Number(port.nativeVlan || 1) : Number(port.accessVlan || 1);
    const svi = (device.svis || []).find(s => s.vlan === vlan);
    return { ip: svi?.ip || '', name: `Vlan${vlan}`, short: `Vlan${vlan}`, ospfIface: { ip: svi?.ip || '', shutdown: false, ospf: svi?.ospf || null }, rawName: port.name };
  }
  return null;
}

function showL3OspfNeighborsText(state, device) {
  if (!device.ospf?.enabled) return '% OSPF is not enabled on this router';
  const lines = ['Neighbor ID     Pri   State           Dead Time   Address         Interface'];
  for (const link of state.links) {
    const myEp = link.a.deviceId === device.id ? link.a : link.b;
    const otherEp = myEp === link.a ? link.b : link.a;
    if (otherEp.deviceId === device.id) continue;
    const other = getDevice(state, otherEp.deviceId);
    if (!other || (other.type !== 'router' && other.type !== 'l3switch')) continue;
    const mine = l3EndpointForShow(device, myEp.ifaceName);
    const theirs = l3EndpointForShow(other, otherEp.ifaceName);
    if (!mine || !theirs || !mine.ip || !theirs.ip) continue;
    const myArea = ospfAreaForInterface(device, mine.ospfIface);
    const otherArea = ospfAreaForInterface(other, theirs.ospfIface);
    if (myArea === null || otherArea === null || Number(myArea) !== Number(otherArea)) continue;
    if ((device.ospf.passiveInterfaces || []).some(p => p === mine.name || p === mine.rawName)) continue;
    const nid = other.ospf?.routerId || (other.type === 'router' ? ospfRouterIdOf(other) : theirs.ip);
    lines.push(`${String(nid).padEnd(16)}1     FULL/-          00:00:38   ${theirs.ip.padEnd(16)}${mine.short}`);
  }
  return lines.join('\n');
}

function showL3VersionText(device) {
  return [
    `Kopolio NetOS Software, KS-9000 Software (KS9000-UNIVERSAL-M), Version 15.2(4)M12, RELEASE SOFTWARE (fc1)`,
    'Support: https://kopolio.dev/support',
    'Copyright (c) 2020-2026 Kopolio Systems, Inc.',
    '',
    `${device.hostname} uptime is 0 days, 0 hours, 12 minutes`,
    'System returned to ROM by power-on',
    'System image file is "flash0:ks9000-netos.bin"',
    '',
    `Kopolio KS-9000 (revision 1.0) with 1024MB of memory.`,
    '24 FastEthernet interfaces',
    '2 Gigabit Ethernet interfaces (routed/SVI capable)',
    '255K bytes of non-volatile configuration memory.',
    '',
    'License Level: ipservices',
    'License Type: Permanent',
    '',
    'Configuration register is 0x2102',
  ].join('\n');
}

function executeL3Internal(state, device, session, raw, inDo) {
  const prompt = promptFor(device, session);
  const trimmed = raw.trim();
  const pendingRes = consumePending(state, device, session, raw, inDo);
  if (pendingRes) return pendingRes;
  if (!trimmed) return { output: '' };

  const tokens = trimmed.split(/\s+/);
  const orig = tokens;
  const lower = tokens.map(t => t.toLowerCase());
  let cmd = lower[0];

  const qIdx = tokens.indexOf('?');
  if (qIdx >= 0) return { output: helpForContext(device, session, tokens.slice(0, qIdx)) };

  const alias = { en: 'enable', dis: 'disable', conf: 'configure', sh: 'show', int: 'interface', wr: 'write', trace: 'traceroute', ex: 'exit' };
  if (alias[cmd]) cmd = alias[cmd];
  if (!alias[lower[0]]) {
    const firstCands = [...new Set([...contextualCandidates(device, session, []).map(c => c.name.toLowerCase()), 'show', 'ping', 'traceroute', 'telnet', 'exit', 'end', 'do'])];
    if (!firstCands.includes(cmd)) {
      const r = resolveKeyword(cmd, firstCands);
      if (r.status === 'ok') cmd = r.value;
      else if (r.status === 'ambiguous') return { output: ambiguousMsg(orig[0]) };
    }
  }

  if (cmd === 'do') {
    if (session.mode === 'user') return { output: invalidMsg(raw, orig[0], prompt) };
    const saved = { mode: session.mode, ifaceName: session.ifaceName, ifaceKind: session.ifaceKind, vlanId: session.vlanId, aclName: session.aclName };
    const res = executeL3Internal(state, device, session, orig.slice(1).join(' '), true);
    session.mode = saved.mode; session.ifaceName = saved.ifaceName; session.ifaceKind = saved.ifaceKind; session.vlanId = saved.vlanId; session.aclName = saved.aclName;
    return res;
  }
  if (cmd === 'end') {
    if (['global', 'iface', 'vlan', 'rip', 'ospf', 'eigrp', 'bgp', 'line', 'acl-std', 'acl-ext'].includes(session.mode)) {
      session.mode = 'priv'; session.ifaceName = null; session.ifaceKind = null; session.vlanId = null; session.aclName = null;
      return { output: '' };
    }
    return { output: invalidMsg(raw, orig[0], prompt) };
  }
  if (cmd === 'exit' || cmd === 'logout') {
    if (['iface', 'vlan', 'rip', 'ospf', 'eigrp', 'bgp', 'line', 'acl-std', 'acl-ext'].includes(session.mode)) {
      session.mode = 'global'; session.ifaceName = null; session.ifaceKind = null; session.vlanId = null; session.aclName = null;
    } else if (session.mode === 'global') session.mode = 'priv';
    else if (session.mode === 'priv') session.mode = 'user';
    else if (session.mode === 'user') return { output: `${device.hostname} — connection closed.` };
    return { output: '' };
  }
  if (cmd === 'enable') {
    if (lower[1] === 'secret' || lower[1] === 'password') {
      if (session.mode !== 'global') return { output: invalidMsg(raw, orig[0], prompt) };
      device.enableSecret = orig.slice(2).join(' ');
      return { output: '' };
    }
    if (session.mode === 'user') session.mode = 'priv';
    return { output: '' };
  }
  if (cmd === 'disable') {
    if (session.mode === 'priv') session.mode = 'user';
    return { output: '' };
  }
  if (cmd === 'terminal') return { output: '' };
  if (cmd === 'configure') {
    if (session.mode !== 'priv') return { output: invalidMsg(raw, orig[0], prompt) };
    if (!lower[1]) return { output: '% Incomplete command.' };
    if (lower[1] === 'terminal' || lower[1] === 't') { session.mode = 'global'; return { output: 'Enter configuration commands, one per line.  End with CNTL/Z.' }; }
    return { output: invalidMsg(raw, orig[1], prompt) };
  }
  if (cmd === 'hostname') {
    if (session.mode !== 'global') return { output: invalidMsg(raw, orig[0], prompt) };
    if (!orig[1]) return { output: '% Incomplete command.' };
    device.hostname = orig[1];
    device.label = orig[1];
    return { output: '' };
  }
  if (cmd === 'interface') {
    if (session.mode !== 'global') return { output: invalidMsg(raw, orig[0], prompt) };
    if (!orig[1]) return { output: '% Incomplete command.' };
    if (/^vlan\d+$/i.test(orig[1])) {
      const vid = parseInt(orig[1].replace(/[^0-9]/g, ''), 10);
      ensureSvi(device, vid);
      session.mode = 'iface'; session.ifaceName = `Vlan${vid}`; session.ifaceKind = 'svi';
      return { output: '' };
    }
    const port = resolveSwitchPort(device, orig[1]);
    if (!port) return { output: `% Invalid interface type and/or assigned "interface" error.` };
    session.mode = 'iface'; session.ifaceName = port.name; session.ifaceKind = 'port';
    return { output: '' };
  }
  if (cmd === 'vlan') {
    if (session.mode !== 'global') return { output: invalidMsg(raw, orig[0], prompt) };
    const id = parseInt(orig[1], 10);
    if (!Number.isFinite(id) || id < 1 || id > 4094) return { output: '% Incomplete command.' };
    ensureSwitchVlan(device, id);
    session.mode = 'vlan'; session.vlanId = id;
    return { output: '' };
  }
  if (cmd === 'line') {
    if (session.mode !== 'global') return { output: invalidMsg(raw, orig[0], prompt) };
    if (lower[1] === 'vty' || lower[1] === 'console' || lower[1] === 'aux') {
      session.mode = 'line'; session.lineRange = orig.slice(1).join(' ');
      return { output: '' };
    }
    return { output: invalidMsg(raw, orig[1] || orig[0], prompt) };
  }

  if (cmd === 'show') {
    if (!lower[1]) return { output: '% Incomplete command.' };
    const showCands = ['access-lists', 'arp', 'cdp', 'clock', 'etherchannel', 'history', 'interfaces', 'ip', 'mac-address-table', 'ntp', 'running-config', 'spanning-tree', 'startup-config', 'version', 'vlan'];
    const r1 = resolveKeyword(lower[1], showCands);
    if (r1.status === 'ambiguous') return { output: ambiguousMsg(orig[1]) };
    if (r1.status !== 'ok') return { output: invalidMsg(raw, orig[1], prompt) };
    const sub = r1.value;
    const extractBlock = (text, name) => {
      const lines = text.split('\n');
      const start = lines.findIndex(l => l === `interface ${name}`);
      if (start < 0) return `% Interface ${name} not found`;
      const out = [lines[start]];
      for (let i = start + 1; i < lines.length; i++) {
        if (lines[i] === '!') break;
        out.push(lines[i]);
      }
      return out.join('\n');
    };
    if (sub === 'running-config' || sub === 'startup-config') {
      const isStartup = sub === 'startup-config';
      if (isStartup && !device.startup) return { output: '% No startup-config present\n(write memory or copy running-config startup-config to save)' };
      const text = renderL3RunningConfig(device, isStartup ? device.startup : undefined);
      const rIface = lower[2] ? resolveKeyword(lower[2], ['interface']) : null;
      if (rIface?.status === 'ok' && orig[3]) {
        const name = /^vlan\d+$/i.test(orig[3]) ? `Vlan${orig[3].replace(/[^0-9]/g, '')}` : resolveSwitchPort(device, orig[3])?.name;
        if (!name) return { output: `% Invalid interface type and/or assigned "interface" error.` };
        return { output: extractBlock(text, name) };
      }
      return { output: text };
    }
    if (sub === 'version') return { output: showL3VersionText(device) };
    if (sub === 'arp') return { output: showL3ArpText(device) };
    if (sub === 'history') return { output: session.history.map((h, i) => `  ${i + 1}  ${h}`).join('\n') || '(no history)' };
    if (sub === 'clock') {
      const d = clockNowFor(device);
      const pad = (n) => String(n).padStart(2, '0');
      return { output: `*${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${String(d.getMilliseconds()).padStart(3, '0')} UTC ${d.toUTCString().slice(0, 16)}` };
    }
    if (sub === 'access-lists') return { output: showAccessListsText(device) };
    if (sub === 'cdp') return { output: showCdpText(state, device, lower[3] === 'detail' || lower[2] === 'detail') };
    if (sub === 'mac-address-table') {
      let filter = null, address = null;
      const rf = lower[2] ? resolveKeyword(lower[2], ['address', 'dynamic', 'static']) : null;
      if (rf?.status === 'ok') {
        if (rf.value === 'address') address = orig[3] || null;
        else filter = rf.value;
      }
      return { output: showSwitchMacTable(device, filter, address) };
    }
    if (sub === 'vlan') {
      if (orig[2] && lower[2] !== 'brief') return { output: showVlanDetailText(device, orig[2]) };
      return { output: showVlanBriefText(device) };
    }
    if (sub === 'etherchannel') return { output: showEtherChannelText(state, device) };
    if (sub === 'spanning-tree') {
      let vlanId = null;
      if (lower[2] === 'vlan' && orig[3]) vlanId = parseInt(orig[3], 10);
      else if (orig[2] && /^\d+$/.test(orig[2])) vlanId = parseInt(orig[2], 10);
      return { output: showSpanningTreeText(state, device, vlanId) };
    }
    if (sub === 'interfaces') {
      if (lower[2] === 'status') return { output: showSwitchInterfacesStatusText(state, device) };
      if (lower[2] === 'trunk') return { output: showSwitchInterfacesTrunkText(device) };
      if (orig[2]) {
        const port = resolveSwitchPort(device, orig[2]);
        if (!port) return { output: `% Invalid interface type and/or assigned "interface" error.` };
        return { output: port.routedPort ? showL3RoutedDetailText(state, device, port) : showSwitchInterfaceDetailText(state, device, port) };
      }
      return { output: (device.ports || []).map(p => p.routedPort ? showL3RoutedDetailText(state, device, p) : showSwitchInterfaceDetailText(state, device, p)).join('\n') };
    }
    if (sub === 'ntp') return { output: showNtpStatusText(device) };
    if (sub === 'clock') {
      const d = clockNowFor(device);
      const pad = (n) => String(n).padStart(2, '0');
      return { output: `*${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${String(d.getMilliseconds()).padStart(3, '0')} UTC ${d.toUTCString().slice(0, 16)}` };
    }
    if (sub === 'ip') {
      if (!lower[2]) return { output: '% Incomplete command.' };
      const r2 = resolveKeyword(lower[2], ['arp', 'bgp', 'eigrp', 'interface', 'nat', 'ospf', 'protocols', 'rip', 'route']);
      if (r2.status === 'ambiguous') return { output: ambiguousMsg(orig[2]) };
      if (r2.status !== 'ok') return { output: invalidMsg(raw, orig[2], prompt) };
      const sub2 = r2.value;
      if (sub2 === 'arp') return { output: showL3ArpText(device) };
      if (sub2 === 'route') {
        if (!lower[3]) return { output: showIpRouteText(state, device) };
        const rr = resolveKeyword(lower[3], ['bgp', 'connected', 'eigrp', 'ospf', 'rip', 'static', 'summary']);
        if (rr.status === 'ok' && rr.value === 'summary') {
          const table = computeRoutingTable(state, device);
          const counts = {};
          for (const r of table) counts[r.type] = (counts[r.type] || 0) + 1;
          return { output: [`IP routing table: ${table.length} routes`, ...Object.entries(counts).map(([k, v]) => `  ${k}: ${v}`)].join('\n') };
        }
        if (rr.status === 'ok') return { output: showIpRouteText(state, device, rr.value) };
        if (isValidIP(orig[3])) {
          const route = lookupRoute(state, device, orig[3]);
          if (!route) return { output: `% Routing entry not found for ${orig[3]}` };
          return { output: `Routing entry for ${route.network}/${route.prefixLen}\n  Known via "${({ C: 'connected', L: 'local', S: 'static', R: 'rip', O: 'ospf', D: 'eigrp', B: 'bgp' })[route.type] || route.type}", distance ${route.ad}, metric ${route.metric}\n  Routing descriptor blocks:\n  ${route.nextHop ? `* ${route.nextHop}, from ${route.nextHop}` : `* directly connected, via ${route.ifaceName}`}` };
        }
        return { output: invalidMsg(raw, orig[3], prompt) };
      }
      if (sub2 === 'interface') {
        if (lower[3] === 'brief') return { output: showL3IpBriefText(state, device) };
        if (orig[3]) {
          if (/^vlan\d+$/i.test(orig[3])) {
            const vid = parseInt(orig[3].replace(/[^0-9]/g, ''), 10);
            const svi = (device.svis || []).find(s => s.vlan === vid);
            if (!svi) return { output: `% Interface Vlan${vid} not found` };
            return { output: [
              `Vlan${vid} is ${svi.shutdown ? 'administratively down' : 'up'}, line protocol is ${svi.shutdown ? 'down' : 'up'}`,
              svi.ip ? `  Internet address is ${svi.ip}/${maskToPrefix(svi.mask)}` : '  Internet address is unassigned',
              `  MTU 1500 bytes, BW 100000 Kbit/sec`,
              svi.aclIn ? `  Inbound access list is ${svi.aclIn}` : null,
              svi.aclOut ? `  Outbound access list is ${svi.aclOut}` : null,
              svi.helperAddress ? `  Helper address is ${svi.helperAddress} (DHCP relay)` : null,
            ].filter(Boolean).join('\n') };
          }
          const port = resolveSwitchPort(device, orig[3]);
          if (!port) return { output: `% Invalid interface type and/or assigned "interface" error.` };
          return { output: port.routedPort ? showL3RoutedDetailText(state, device, port) : showSwitchInterfaceDetailText(state, device, port) };
        }
        return { output: showL3IpBriefText(state, device) };
      }
      if (sub2 === 'protocols') return { output: showIpProtocolsText(state, device) };
      if (sub2 === 'ospf') {
        const r3 = lower[3] ? resolveKeyword(lower[3], ['database', 'interface', 'neighbor']) : null;
        if (r3?.status === 'ok' && r3.value === 'neighbor') return { output: showL3OspfNeighborsText(state, device) };
        if (r3?.status === 'ok' && r3.value === 'database') {
          const table = computeRoutingTable(state, device).filter(r => r.type === 'O');
          return { output: table.length ? table.map(r => `OSPF /${r.prefixLen} ${r.network} via ${r.nextHop} cost ${r.metric}`).join('\n') : '(OSPF database is empty)' };
        }
        return { output: showOspfText(state, device) };
      }
      if (sub2 === 'rip') return { output: showRipDatabaseText(state, device) };
      if (sub2 === 'eigrp') return { output: showEigrpNeighborsText(state, device) };
      if (sub2 === 'bgp') return { output: showBgpText(state, device) };
      if (sub2 === 'nat') {
        const r3 = lower[3] ? resolveKeyword(lower[3], ['statistics', 'translations']) : null;
        if (r3?.status === 'ok' && r3.value === 'statistics') {
          const n = (device._natTranslations || []).length;
          return { output: `Total active translations: ${n}\nHits: ${n}\nMisses: 0` };
        }
        return { output: showNatTranslationsText(device) };
      }
      return { output: invalidMsg(raw, orig[2], prompt) };
    }
    return { output: invalidMsg(raw, orig[1], prompt) };
  }

  if (cmd === 'ping') {
    if (!orig[1]) {
      session.pending = { type: 'ping', step: 0, answers: {} };
      return { output: '' };
    }
    return runPingCommand(state, device, orig[1], 5, 100);
  }
  if (cmd === 'telnet') {
    if (!orig[1]) return { output: '% Incomplete command.' };
    const dst = resolveTargetIP(state, device, orig[1]);
    if (!dst) return { output: `% Unknown host or invalid IP address: ${orig[1]}` };
    const trace = tcpConnect(state, device.id, dst, 23, 49152);
    const prefix = [`Trying ${dst}...`];
    const suffix = trace.success ? [`Escape sequence is 'Ctrl-^X'.`, `[Connected to ${dst}]`] : [trace.reason === 'tcp-rst' ? '% Connection refused by remote host' : '% Connection timed out; destination host unreachable'];
    return { output: [...prefix, ...suffix].join('\n'), meta: { pingInfo: { prefix, suffix, trace, dstIP: dst } } };
  }
  if (cmd === 'traceroute') {
    if (!orig[1]) return { output: 'Usage: traceroute <A.B.C.D>' };
    const dst = resolveTargetIP(state, device, orig[1]);
    if (!dst) return { output: `% Unknown host or invalid IP address: ${orig[1]}` };
    const tr = tracerouteTrace(state, device.id, dst, 15);
    const animTrace = pingTrace(state, device.id, dst);
    const prefix = ['Type escape sequence to abort.', `Tracing the route to ${dst}`, ''];
    const suffix = tr.hops.map(h => h.status === 'timeout' ? `  ${h.ttl}  * * *` : `  ${h.ttl}  ${h.ip}  1 msec`);
    return { output: [...prefix, ...suffix].join('\n'), meta: { traceInfo: { prefix, suffix, trace: animTrace, dstIP: dst } } };
  }

  if (cmd === 'copy') {
    if (session.mode === 'user') return { output: invalidMsg(raw, orig[0], prompt) };
    if (!lower[1] || !lower[2]) return { output: '% Incomplete command.' };
    const fileCands = ['flash', 'running-config', 'startup-config', 'tftp'];
    const srcR = resolveKeyword(lower[1], fileCands);
    const dstR = resolveKeyword(lower[2], fileCands);
    if (srcR.status === 'ambiguous') return { output: ambiguousMsg(orig[1]) };
    if (dstR.status === 'ambiguous') return { output: ambiguousMsg(orig[2]) };
    if (srcR.status !== 'ok') return { output: invalidMsg(raw, orig[1], prompt) };
    if (dstR.status !== 'ok') return { output: invalidMsg(raw, orig[2], prompt) };
    if (srcR.value === 'running-config' && dstR.value === 'startup-config') {
      saveL3StartupConfig(device);
      return { output: 'Building configuration...\n[OK]' };
    }
    if (srcR.value === 'startup-config' && dstR.value === 'running-config') {
      if (!device.startup) return { output: '% startup-config not present' };
      applyL3Snapshot(device, device.startup);
      return { output: 'Building configuration...\n[OK]' };
    }
    return { output: `% Copy from ${srcR.value} to ${dstR.value} is not supported in this simulator` };
  }
  if (cmd === 'write') {
    if (session.mode === 'user') return { output: invalidMsg(raw, orig[0], prompt) };
    saveL3StartupConfig(device);
    return { output: 'Building configuration...\n[OK]' };
  }
  if (cmd === 'erase') {
    if (session.mode !== 'priv') return { output: invalidMsg(raw, orig[0], prompt) };
    const r = lower[1] ? resolveKeyword(lower[1], ['nvram:', 'startup-config']) : null;
    if (!lower[1]) return { output: '% Incomplete command.' };
    if (r.status !== 'ok') return { output: invalidMsg(raw, orig[1], prompt) };
    session.pending = { type: 'erase' };
    return { output: 'Erasing the nvram filesystem will erase all configuration files!  Continue?' };
  }
  if (cmd === 'reload') {
    if (session.mode !== 'priv') return { output: invalidMsg(raw, orig[0], prompt) };
    session.pending = { type: 'reload' };
    return { output: 'Proceed with reload?' };
  }
  if (cmd === 'clock') {
    if (session.mode !== 'priv') return { output: invalidMsg(raw, orig[0], prompt) };
    return handleClockSet(device, orig, lower, raw, prompt);
  }
  if (cmd === 'debug' || cmd === 'undebug') {
    if (session.mode === 'user') return { output: invalidMsg(raw, orig[0], prompt) };
    if (!device.debug) device.debug = [];
    const turnOn = cmd === 'debug';
    if (lower[1] === 'all' || !lower[1]) {
      device.debug = turnOn ? ['ip packet', 'ip routing'] : [];
      return { output: turnOn ? 'All debugging is on' : '% All debug information disabled' };
    }
    const r = resolveKeyword(lower[1], ['ip']);
    if (r.status !== 'ok') return { output: invalidMsg(raw, orig[1], prompt) };
    const r2 = lower[2] ? resolveKeyword(lower[2], ['packet', 'routing']) : null;
    if (!lower[2] || r2.status !== 'ok') return { output: '% Incomplete command.' };
    const flag = `ip ${r2.value}`;
    if (turnOn) {
      if (!device.debug.includes(flag)) device.debug.push(flag);
      return { output: r2.value === 'packet' ? 'IP packet event debugging is on' : 'IP routing debugging is on' };
    }
    device.debug = device.debug.filter(f => f !== flag);
    return { output: '% IP debug disabled' };
  }
  if (cmd === 'clear') {
    const r = lower[1] ? resolveKeyword(lower[1], ['arp', 'counters', 'mac-address-table']) : null;
    if (r?.status === 'ok') {
      if (r.value === 'arp') device.arpCache = {};
      if (r.value === 'mac-address-table') device.macTable = {};
    }
    return { output: '' };
  }

  // ---- no 명령 (L3) ----
  if (cmd === 'no') {
    let second = lower[1];
    if (!second) return { output: '% Incomplete command.' };
    {
      const normNo = normalizeNoSecond(device, session, lower);
      if (normNo.ambiguous) return { output: ambiguousMsg(orig[1]) };
      second = normNo.second;
    }
    const resolvePassiveName = (token) => {
      if (!token) return null;
      if (/^vlan\d+$/i.test(token)) return `Vlan${token.replace(/[^0-9]/g, '')}`;
      return resolveSwitchPort(device, token)?.name || null;
    };
    const removePassive = (proto, token) => {
      const cfg = device[proto];
      if (!cfg || !Array.isArray(cfg.passiveInterfaces)) return;
      const name = resolvePassiveName(token);
      cfg.passiveInterfaces = cfg.passiveInterfaces.filter(p => p !== name && p !== token);
    };
    if (session.mode === 'iface') {
      if (session.ifaceKind === 'svi') {
        const svi = ensureSvi(device, Number(String(session.ifaceName).replace('Vlan', '')));
        if (second === 'shutdown') { svi.shutdown = false; return { output: '' }; }
        if (second === 'ip') {
          if (lower[2] === 'address') { svi.ip = ''; svi.mask = ''; return { output: '' }; }
          if (lower[2] === 'ospf') { svi.ospf = null; return { output: '' }; }
          if (lower[2] === 'access-group') {
            if (lower[4] === 'in') svi.aclIn = '';
            else if (lower[4] === 'out') svi.aclOut = '';
            else { svi.aclIn = ''; svi.aclOut = ''; }
            return { output: '' };
          }
          if (lower[2] === 'nat') { svi.natRole = ''; return { output: '' }; }
          if (lower[2] === 'helper-address') { svi.helperAddress = ''; return { output: '' }; }
        }
        return { output: invalidMsg(raw, orig[1], prompt) };
      }
      const port = getSwitchPort(device, session.ifaceName);
      if (!port) return { output: invalidMsg(raw, orig[0], prompt) };
      if (second === 'shutdown') { port.shutdown = false; return { output: '' }; }
      if (second === 'description') { port.description = ''; return { output: '' }; }
      if (second === 'duplex') { port.duplex = ''; return { output: '' }; }
      if (second === 'speed') { port.speed = ''; return { output: '' }; }
      if (second === 'mtu') { port.mtu = ''; return { output: '' }; }
      if (second === 'switchport') {
        if (lower[2] === 'port-security') { port.portSecurity = null; return { output: '' }; }
        if (lower[2] === 'access') { port.accessVlan = 1; return { output: '' }; }
        if (lower[2] === 'trunk') { port.allowedVlans = 'all'; port.nativeVlan = 1; return { output: '' }; }
        port.routedPort = true; // 'no switchport' = routed 포트로 전환
        return { output: '' };
      }
      if (second === 'channel-group') { port.channelGroup = 0; port.lacpMode = ''; return { output: '' }; }
      if (second === 'spanning-tree') {
        if (lower[2] === 'portfast') port.portfast = false;
        else if (lower[2] === 'cost') port.stpCost = null;
        else if (lower[2] === 'port-priority') port.stpPriority = null;
        else return { output: invalidMsg(raw, orig[2] || orig[1], prompt) };
        return { output: '' };
      }
      if (second === 'ip') {
        if (lower[2] === 'address') { port.ip = ''; port.mask = ''; return { output: '' }; }
        if (lower[2] === 'ospf') { port.ospf = null; return { output: '' }; }
        if (lower[2] === 'access-group') {
          if (lower[4] === 'in') port.aclIn = '';
          else if (lower[4] === 'out') port.aclOut = '';
          else { port.aclIn = ''; port.aclOut = ''; }
          return { output: '' };
        }
        if (lower[2] === 'nat') { port.natRole = ''; return { output: '' }; }
        if (lower[2] === 'helper-address') { port.helperAddress = ''; return { output: '' }; }
      }
      return { output: invalidMsg(raw, orig[1], prompt) };
    }
    if (session.mode === 'global') {
      if (second === 'hostname') {
        device.hostname = device._defaultHostname || device.hostname;
        device.label = device.hostname;
        return { output: '' };
      }
      if (second === 'banner') { device.bannerMotd = ''; return { output: '' }; }
      if (second === 'enable') { device.enableSecret = ''; return { output: '' }; }
      if (second === 'ntp') {
        if (lower[2] === 'server') {
          const ip = resolveTargetIP(state, device, orig[3]);
          device.ntpServers = (device.ntpServers || []).filter(x => x !== ip && x !== orig[3]);
          return { output: '' };
        }
        if (lower[2] === 'master') { delete device.ntpMaster; return { output: '' }; }
        return { output: invalidMsg(raw, orig[1], prompt) };
      }
      if (second === 'username') {
        device.usernames = (device.usernames || []).filter(u => u.name !== orig[2]);
        return { output: '' };
      }
      if (second === 'access-list') {
        const key = orig[2];
        device.acls = (device.acls || []).filter(a => String(a.id) !== String(key) && String(a.name) !== String(key));
        return { output: '' };
      }
      if (second === 'vlan') {
        const id = parseInt(orig[2], 10);
        if (Number.isFinite(id) && id !== 1) {
          device.vlans = (device.vlans || []).filter(v => v.id !== id);
          device.svis = (device.svis || []).filter(s => s.vlan !== id);
          for (const p of device.ports || []) {
            if (Number(p.accessVlan) === id) p.accessVlan = 1;
            if (Array.isArray(p.allowedVlans)) p.allowedVlans = p.allowedVlans.filter(v => v !== id);
          }
        }
        return { output: '' };
      }
      if (second === 'ip') {
        if (lower[2] === 'routing') { device.ipRouting = false; return { output: '' }; }
        if (lower[2] === 'route') {
          const [net, mask, nh] = [orig[2], orig[3], orig[4]];
          device.staticRoutes = (device.staticRoutes || []).filter(s =>
            !(s.network === net && s.mask === mask && (s.nextHop === nh || s.ifaceName === nh)));
          return { output: '' };
        }
        if (lower[2] === 'domain-lookup') { device.domainLookup = true; return { output: '' }; }
        if (lower[2] === 'classless') { device.classless = false; return { output: '' }; }
        if (lower[2] === 'host') {
          device.ipHosts = (device.ipHosts || []).filter(h => h.name.toLowerCase() !== String(orig[3] || '').toLowerCase());
          return { output: '' };
        }
        if (lower[2] === 'default-gateway') { device.net.gateway = ''; return { output: '' }; }
        if (lower[2] === 'nat' && lower[3] === 'inside' && lower[4] === 'source') {
          if (lower[5] === 'static') device.natRules = (device.natRules || []).filter(r => !(r.type === 'static' && r.local === orig[6]));
          else device.natRules = (device.natRules || []).filter(r => !(r.type === 'overload' && String(r.list) === String(orig[6])));
          return { output: '' };
        }
        return { output: invalidMsg(raw, orig[1], prompt) };
      }
      if (second === 'router') {
        const pr = lower[2] ? resolveKeyword(lower[2], ['bgp', 'eigrp', 'ospf', 'rip']) : null;
        if (pr?.status === 'ok') {
          if (pr.value === 'rip') device.rip.enabled = false;
          if (pr.value === 'ospf') device.ospf.enabled = false;
          if (pr.value === 'eigrp' && device.eigrp) device.eigrp.enabled = false;
          if (pr.value === 'bgp' && device.bgp) device.bgp.enabled = false;
          return { output: '' };
        }
        return { output: pr?.status === 'ambiguous' ? ambiguousMsg(orig[2]) : invalidMsg(raw, orig[2] || orig[1], prompt) };
      }
      if (second === 'spanning-tree') {
        if (lower[2] === 'vlan') {
          if (device.spanningTree?.priorities) delete device.spanningTree.priorities[orig[3]];
        } else if (lower[2] === 'mode') device.spanningTree.mode = 'pvst';
        else device.spanningTree.priority = 32768;
        return { output: '' };
      }
      if (second === 'debug') {
        if (!lower[2] || lower[2] === 'all') device.debug = [];
        else if (lower[2] === 'ip') device.debug = (device.debug || []).filter(f => f !== `ip ${lower[3] || ''}`);
        return { output: '% All debug information disabled' };
      }
      return { output: invalidMsg(raw, orig[1], prompt) };
    }
    if (session.mode === 'rip') {
      if (second === 'network' && orig[2]) { device.rip.networks = device.rip.networks.filter(n => n !== orig[2]); return { output: '' }; }
      if (second === 'auto-summary') { device.rip.autoSummary = true; return { output: '' }; }
      if (second === 'passive-interface') { removePassive('rip', orig[2]); return { output: '' }; }
      if (second === 'redistribute') { device.rip.redistributeStatic = false; return { output: '' }; }
      if (second === 'default-information') { device.rip.defaultInformation = false; return { output: '' }; }
      if (second === 'version') { device.rip.version = 2; return { output: '' }; }
      return { output: invalidMsg(raw, orig[1], prompt) };
    }
    if (session.mode === 'ospf') {
      if (second === 'network' && orig[2]) { device.ospf.networks = device.ospf.networks.filter(n => n.network !== orig[2]); return { output: '' }; }
      if (second === 'router-id') { device.ospf.routerId = ''; return { output: '' }; }
      if (second === 'passive-interface') { removePassive('ospf', orig[2]); return { output: '' }; }
      if (second === 'redistribute') { device.ospf.redistributeStatic = false; return { output: '' }; }
      if (second === 'default-information') { device.ospf.defaultInformation = false; return { output: '' }; }
      if (second === 'log-adjacency-changes') { device.ospf.logAdjacency = false; return { output: '' }; }
      return { output: invalidMsg(raw, orig[1], prompt) };
    }
    if (session.mode === 'eigrp') {
      if (second === 'network' && orig[2]) {
        device.eigrp.networks = device.eigrp.networks.filter(n => !(n.network === orig[2] && (orig[3] ? n.wildcard === orig[3] : true)));
        return { output: '' };
      }
      if (second === 'passive-interface') { removePassive('eigrp', orig[2]); return { output: '' }; }
      if (second === 'redistribute') { device.eigrp.redistributeStatic = false; return { output: '' }; }
      if (second === 'default-information') { device.eigrp.defaultInformation = false; return { output: '' }; }
      return { output: invalidMsg(raw, orig[1], prompt) };
    }
    if (session.mode === 'bgp') {
      if (second === 'neighbor' && orig[2]) { device.bgp.neighbors = (device.bgp.neighbors || []).filter(n => n.ip !== orig[2]); return { output: '' }; }
      if (second === 'network' && orig[2]) { device.bgp.networks = (device.bgp.networks || []).filter(n => n.network !== orig[2]); return { output: '' }; }
      if (second === 'redistribute') { device.bgp.redistributeStatic = false; return { output: '' }; }
      if (second === 'router-id') { device.bgp.routerId = ''; return { output: '' }; }
      return { output: invalidMsg(raw, orig[1], prompt) };
    }
    if (session.mode === 'vlan') {
      const vlan = (device.vlans || []).find(v => v.id === session.vlanId);
      if (second === 'name' && vlan) { vlan.name = `VLAN${vlan.id}`; return { output: '' }; }
      if (second === 'state' && vlan) { vlan.state = 'active'; return { output: '' }; }
      return { output: invalidMsg(raw, orig[1], prompt) };
    }
    if (session.mode === 'line') {
      if (!device.lineVty) device.lineVty = { password: '', transport: '' };
      if (second === 'password') { device.lineVty.password = ''; return { output: '' }; }
      if (second === 'login') { device.lineVty.login = false; return { output: '' }; }
      if (second === 'transport') { device.lineVty.transport = ''; return { output: '' }; }
      return { output: invalidMsg(raw, orig[1], prompt) };
    }
    if (session.mode === 'acl-std' || session.mode === 'acl-ext') {
      const acl = (device.acls || []).find(a => String(a.name) === String(session.aclName));
      if (acl && (lower[1] === 'permit' || lower[1] === 'deny')) {
        const rule = parseAclRule(orig.slice(1), session.mode === 'acl-ext');
        if (rule) {
          const key = formatAclRule(rule);
          acl.rules = acl.rules.filter(r => formatAclRule(r) !== key);
          return { output: '' };
        }
      }
      return { output: invalidMsg(raw, orig[1] || orig[0], prompt) };
    }
    if (session.mode === 'priv' && second === 'debug') {
      if (!lower[2] || lower[2] === 'all') device.debug = [];
      else if (lower[2] === 'ip') device.debug = (device.debug || []).filter(f => f !== `ip ${lower[3] || ''}`);
      return { output: '% All debug information disabled' };
    }
    return { output: invalidMsg(raw, orig[0], prompt) };
  }

  // ---- 인터페이스 서브모드 (L3 포트/SVI) ----
  if (session.mode === 'iface') {
    const applySwitchport = (port) => {
      if (!lower[1]) return { output: '% Incomplete command.' };
      const r2 = resolveKeyword(lower[1], ['access', 'mode', 'nonegotiate', 'port-security', 'trunk']);
      if (r2.status === 'ambiguous') return { output: ambiguousMsg(orig[1]) };
      if (r2.status !== 'ok') return { output: invalidMsg(raw, orig[1], prompt) };
      if (r2.value === 'mode') {
        if (port.routedPort) port.routedPort = false;
        const r3 = lower[2] ? resolveKeyword(lower[2], ['access', 'dynamic', 'trunk']) : null;
        if (!lower[2]) return { output: '% Incomplete command.' };
        if (r3.status === 'ambiguous') return { output: ambiguousMsg(orig[2]) };
        if (r3.status !== 'ok') return { output: invalidMsg(raw, orig[2], prompt) };
        port.mode = r3.value;
        return { output: '' };
      }
      if (r2.value === 'access') {
        if (port.routedPort) port.routedPort = false;
        if (lower[2] !== 'vlan') return { output: invalidMsg(raw, orig[2] || orig[1], prompt) };
        const id = parseInt(orig[3], 10);
        if (!Number.isFinite(id)) return { output: '% Incomplete command.' };
        ensureSwitchVlan(device, id);
        port.accessVlan = id;
        if (port.mode === 'dynamic') port.mode = 'access';
        return { output: '' };
      }
      if (r2.value === 'trunk') {
        if (port.routedPort) port.routedPort = false;
        const r3 = lower[2] ? resolveKeyword(lower[2], ['allowed', 'native']) : null;
        if (!lower[2]) return { output: '% Incomplete command.' };
        if (r3.status !== 'ok') return { output: invalidMsg(raw, orig[2], prompt) };
        if (r3.value === 'native') {
          if (lower[3] !== 'vlan' || !orig[4]) return { output: '% Incomplete command.' };
          const id = parseInt(orig[4], 10);
          if (!Number.isFinite(id)) return { output: '% Incomplete command.' };
          ensureSwitchVlan(device, id);
          port.nativeVlan = id;
          return { output: '' };
        }
        if (lower[3] !== 'vlan') return { output: '% Incomplete command.' };
        if (lower[4] === 'all') { port.allowedVlans = 'all'; return { output: '' }; }
        if (lower[4] === 'none') { port.allowedVlans = []; return { output: '' }; }
        const op = lower[4] ? resolveKeyword(lower[4], ['add', 'all', 'none', 'remove']) : null;
        let action = 'replace';
        let listStart = 4;
        if (op?.status === 'ok' && (op.value === 'add' || op.value === 'remove')) { action = op.value; listStart = 5; }
        const list = parseVlanListString(orig.slice(listStart).join(' '));
        if (!list.length && action === 'replace') return { output: '% Incomplete command.' };
        if (action === 'replace') port.allowedVlans = list;
        else {
          const current = port.allowedVlans === 'all' ? (device.vlans || []).map(v => v.id) : [...(port.allowedVlans || [])];
          port.allowedVlans = action === 'add'
            ? [...new Set([...current, ...list])].sort((a, b) => a - b)
            : current.filter(v => !list.includes(v));
        }
        return { output: '' };
      }
      if (r2.value === 'port-security') {
        if (!port.portSecurity) port.portSecurity = { enabled: false, maximum: 2, violation: 'shutdown', macs: [] };
        const sec = port.portSecurity;
        if (!orig[2]) { sec.enabled = true; return { output: '' }; }
        const r3 = resolveKeyword(lower[2], ['aging', 'mac-address', 'maximum', 'violation']);
        if (r3.status === 'ambiguous') return { output: ambiguousMsg(orig[2]) };
        if (r3.status !== 'ok') return { output: invalidMsg(raw, orig[2], prompt) };
        if (r3.value === 'maximum') {
          const v = parseInt(orig[3], 10);
          if (!Number.isFinite(v)) return { output: '% Incomplete command.' };
          sec.maximum = v;
        } else if (r3.value === 'violation') {
          const rv = lower[3] ? resolveKeyword(lower[3], ['protect', 'restrict', 'shutdown']) : null;
          if (rv?.status !== 'ok') return { output: invalidMsg(raw, orig[3] || orig[2], prompt) };
          sec.violation = rv.value;
        } else if (r3.value === 'mac-address') {
          if (!orig[3]) return { output: '% Incomplete command.' };
          if (!sec.macs.includes(orig[3].toUpperCase())) sec.macs.push(orig[3].toUpperCase());
        }
        sec.enabled = true;
        return { output: '' };
      }
      if (r2.value === 'nonegotiate') return { output: '' };
      return { output: invalidMsg(raw, orig[1], prompt) };
    };

    if (session.ifaceKind === 'svi') {
      const svi = ensureSvi(device, Number(String(session.ifaceName).replace('Vlan', '')));
      if (cmd === 'shutdown') { svi.shutdown = true; return { output: '' }; }
      if (cmd === 'description') { svi.description = orig.slice(1).join(' '); return { output: '' }; }
      if (cmd === 'ip') {
        if (!lower[1]) return { output: '% Incomplete command.' };
        const ri = resolveKeyword(lower[1], ['access-group', 'address', 'helper-address', 'nat', 'ospf']);
        if (ri.status === 'ambiguous') return { output: ambiguousMsg(orig[1]) };
        if (ri.status !== 'ok') return { output: invalidMsg(raw, orig[1], prompt) };
        if (ri.value === 'address') {
          if (!orig[2] || !orig[3]) return { output: '% Incomplete command.' };
          if (!isValidIP(orig[2])) return { output: invalidMsg(raw, orig[2], prompt) };
          if (!isValidMask(orig[3])) return { output: `% Bad mask ${orig[3]} for address ${orig[2]}` };
          svi.ip = orig[2]; svi.mask = orig[3];
          return { output: '' };
        }
        if (ri.value === 'ospf') {
          const pid = parseInt(orig[2], 10) || 1;
          const ai = lower.indexOf('area');
          const area = ai >= 0 && orig[ai + 1] !== undefined ? (parseInt(orig[ai + 1], 10) || 0) : 0;
          svi.ospf = { pid, area };
          if (!device.ospf) device.ospf = { enabled: false, pid: 1, routerId: '', networks: [] };
          device.ospf.enabled = true; device.ospf.pid = pid;
          return { output: '' };
        }
        if (ri.value === 'access-group') {
          if (!orig[2] || !orig[3]) return { output: '% Incomplete command.' };
          const rd = resolveKeyword(lower[3], ['in', 'out']);
          if (rd.status !== 'ok') return { output: invalidMsg(raw, orig[3], prompt) };
          if (rd.value === 'in') svi.aclIn = orig[2]; else svi.aclOut = orig[2];
          return { output: '' };
        }
        if (ri.value === 'nat') {
          const r = lower[2] ? resolveKeyword(lower[2], ['inside', 'outside']) : null;
          if (r?.status !== 'ok') return { output: invalidMsg(raw, orig[2] || orig[1], prompt) };
          svi.natRole = r.value;
          return { output: '' };
        }
        if (ri.value === 'helper-address') {
          if (!isValidIP(orig[2] || '')) return { output: '% Incomplete command.' };
          svi.helperAddress = orig[2];
          return { output: '' };
        }
        return { output: invalidMsg(raw, orig[1], prompt) };
      }
      return { output: invalidMsg(raw, orig[0], prompt) };
    }

    const port = getSwitchPort(device, session.ifaceName);
    if (!port) { session.mode = 'global'; return { output: invalidMsg(raw, orig[0], prompt) }; }
    if (cmd === 'shutdown') { port.shutdown = true; return { output: '' }; }
    if (cmd === 'description') { port.description = orig.slice(1).join(' '); return { output: '' }; }
    if (cmd === 'duplex') {
      const r = lower[1] ? resolveKeyword(lower[1], ['auto', 'full', 'half']) : null;
      if (!lower[1]) return { output: '% Incomplete command.' };
      if (r.status === 'ambiguous') return { output: ambiguousMsg(orig[1]) };
      if (r.status !== 'ok') return { output: invalidMsg(raw, orig[1], prompt) };
      port.duplex = r.value; return { output: '' };
    }
    if (cmd === 'speed') {
      const v = orig[1] ? String(parseInt(orig[1], 10)) : '';
      if (!v || v === 'NaN') return { output: '% Incomplete command.' };
      port.speed = v; return { output: '' };
    }
    if (cmd === 'mtu') {
      const v = parseInt(orig[1], 10);
      if (!Number.isFinite(v)) return { output: '% Incomplete command.' };
      port.mtu = String(v); return { output: '' };
    }
    if (cmd === 'switchport') {
      if (!lower[1]) { port.routedPort = false; return { output: '' }; }
      return applySwitchport(port);
    }
    if (cmd === 'channel-group') {
      if (port.routedPort) return { output: invalidMsg(raw, orig[0], prompt) };
      const gid = parseInt(orig[1], 10);
      if (!Number.isFinite(gid) || gid < 1 || gid > 48) return { output: '% Incomplete command.' };
      let mode = 'active';
      const modeIdx = lower[2] === 'mode' ? 3 : 2;
      const modeTok = lower[modeIdx];
      if (modeTok) {
        const rm = resolveKeyword(modeTok, ['active', 'passive', 'on', 'desirable', 'auto']);
        if (rm.status === 'ambiguous') return { output: ambiguousMsg(orig[modeIdx]) };
        if (rm.status !== 'ok') return { output: invalidMsg(raw, orig[modeIdx], prompt) };
        mode = rm.value === 'desirable' ? 'active' : rm.value === 'auto' ? 'passive' : rm.value;
      }
      port.channelGroup = gid;
      port.lacpMode = mode;
      return { output: '' };
    }
    if (cmd === 'spanning-tree') {
      if (port.routedPort) return { output: invalidMsg(raw, orig[0], prompt) };
      const r2 = lower[1] ? resolveKeyword(lower[1], ['bpduguard', 'cost', 'port-priority', 'portfast']) : null;
      if (!lower[1]) return { output: '% Incomplete command.' };
      if (r2.status === 'ambiguous') return { output: ambiguousMsg(orig[1]) };
      if (r2.status !== 'ok') return { output: invalidMsg(raw, orig[1], prompt) };
      if (r2.value === 'portfast') port.portfast = true;
      else if (r2.value === 'cost') port.stpCost = parseInt(orig[2], 10);
      else if (r2.value === 'port-priority') port.stpPriority = parseInt(orig[2], 10);
      return { output: '' };
    }
    if (cmd === 'ip') {
      if (!lower[1]) return { output: '% Incomplete command.' };
      const ri = resolveKeyword(lower[1], ['access-group', 'address', 'helper-address', 'nat', 'ospf']);
      if (ri.status === 'ambiguous') return { output: ambiguousMsg(orig[1]) };
      if (ri.status !== 'ok') return { output: invalidMsg(raw, orig[1], prompt) };
      if (ri.value === 'address') {
        if (!port.routedPort) return { output: invalidMsg(raw, orig[1], prompt) };
        if (!orig[2] || !orig[3]) return { output: '% Incomplete command.' };
        if (!isValidIP(orig[2])) return { output: invalidMsg(raw, orig[2], prompt) };
        if (!isValidMask(orig[3])) return { output: `% Bad mask ${orig[3]} for address ${orig[2]}` };
        port.ip = orig[2]; port.mask = orig[3];
        return { output: '' };
      }
      if (ri.value === 'ospf') {
        const pid = parseInt(orig[2], 10) || 1;
        const ai = lower.indexOf('area');
        const area = ai >= 0 && orig[ai + 1] !== undefined ? (parseInt(orig[ai + 1], 10) || 0) : 0;
        port.ospf = { pid, area };
        if (!device.ospf) device.ospf = { enabled: false, pid: 1, routerId: '', networks: [] };
        device.ospf.enabled = true; device.ospf.pid = pid;
        return { output: '' };
      }
      if (ri.value === 'access-group') {
        if (!orig[2] || !orig[3]) return { output: '% Incomplete command.' };
        const rd = resolveKeyword(lower[3], ['in', 'out']);
        if (rd.status !== 'ok') return { output: invalidMsg(raw, orig[3], prompt) };
        if (rd.value === 'in') port.aclIn = orig[2]; else port.aclOut = orig[2];
        return { output: '' };
      }
      if (ri.value === 'nat') {
        const r = lower[2] ? resolveKeyword(lower[2], ['inside', 'outside']) : null;
        if (r?.status !== 'ok') return { output: invalidMsg(raw, orig[2] || orig[1], prompt) };
        port.natRole = r.value;
        return { output: '' };
      }
      if (ri.value === 'helper-address') {
        if (!isValidIP(orig[2] || '')) return { output: '% Incomplete command.' };
        port.helperAddress = orig[2];
        return { output: '' };
      }
      return { output: invalidMsg(raw, orig[1], prompt) };
    }
    return { output: invalidMsg(raw, orig[0], prompt) };
  }

  // ---- VLAN 서브모드 (L3) ----
  if (session.mode === 'vlan') {
    const vlan = (device.vlans || []).find(v => v.id === session.vlanId);
    if (!vlan) { session.mode = 'global'; return { output: invalidMsg(raw, orig[0], prompt) }; }
    if (cmd === 'name') { vlan.name = orig.slice(1).join(' '); return { output: '' }; }
    if (cmd === 'state') {
      const r = lower[1] ? resolveKeyword(lower[1], ['active', 'suspend']) : null;
      if (r?.status !== 'ok') return { output: invalidMsg(raw, orig[1] || orig[0], prompt) };
      vlan.state = r.value;
      return { output: '' };
    }
    return { output: invalidMsg(raw, orig[0], prompt) };
  }

  // ---- ACL 서브모드 (L3) ----
  if (session.mode === 'acl-std' || session.mode === 'acl-ext') {
    const isExt = session.mode === 'acl-ext';
    const acl = findOrCreateAcl(device, { name: session.aclName || 'ACL', type: isExt ? 'extended' : 'standard' });
    if (cmd === 'permit' || cmd === 'deny') {
      const rule = parseAclRule(orig, isExt);
      if (!rule) return { output: invalidMsg(raw, orig[1] || orig[0], prompt) };
      acl.rules.push(rule);
      return { output: '' };
    }
    if (cmd === 'remark') {
      acl.rules.push({ action: 'remark', remark: orig.slice(1).join(' '), protocol: null, src: null, dst: null, dstPort: null, matches: 0 });
      return { output: '' };
    }
    return { output: invalidMsg(raw, orig[0], prompt) };
  }

  // ---- 프로토콜 서브모드 (L3) ----
  const passiveName = (token) => {
    if (!token) return null;
    if (/^vlan\d+$/i.test(token)) return `Vlan${token.replace(/[^0-9]/g, '')}`;
    return resolveSwitchPort(device, token)?.name || null;
  };
  if (session.mode === 'rip') {
    if (cmd === 'network') {
      if (!orig[1] || !isValidIP(orig[1])) return { output: '% Incomplete command.' };
      if (!device.rip.networks.includes(orig[1])) device.rip.networks.push(orig[1]);
      return { output: '' };
    }
    if (cmd === 'version') { device.rip.version = parseInt(orig[1], 10) || 2; return { output: '' }; }
    if (cmd === 'auto-summary') { device.rip.autoSummary = true; return { output: '' }; }
    if (cmd === 'passive-interface') {
      const name = passiveName(orig[1]);
      if (!name) return { output: invalidMsg(raw, orig[1] || orig[0], prompt) };
      if (!Array.isArray(device.rip.passiveInterfaces)) device.rip.passiveInterfaces = [];
      if (!device.rip.passiveInterfaces.includes(name)) device.rip.passiveInterfaces.push(name);
      return { output: '' };
    }
    if (cmd === 'redistribute') { if (lower[1] === 'static') device.rip.redistributeStatic = true; return { output: '' }; }
    if (cmd === 'default-information') { device.rip.defaultInformation = true; return { output: '' }; }
    if (cmd === 'timers') {
      const vals = orig.slice(2, 6).map(x => parseInt(x, 10));
      if (vals.length && vals.every(Number.isFinite)) device.rip.timers = vals;
      return { output: '' };
    }
    if (cmd === 'neighbor') {
      if (!isValidIP(orig[1] || '')) return { output: '% Incomplete command.' };
      if (!Array.isArray(device.rip.neighbors)) device.rip.neighbors = [];
      if (!device.rip.neighbors.some(n => n.ip === orig[1])) device.rip.neighbors.push({ ip: orig[1] });
      return { output: '' };
    }
    return { output: invalidMsg(raw, orig[0], prompt) };
  }
  if (session.mode === 'ospf') {
    if (cmd === 'network') {
      if (!orig[1] || !orig[2]) return { output: '% Incomplete command.' };
      if (!isValidIP(orig[1]) || !isValidIP(orig[2])) return { output: invalidMsg(raw, orig[1], prompt) };
      let area = 0;
      const ai = lower.indexOf('area');
      if (ai >= 0 && orig[ai + 1] !== undefined) area = parseInt(orig[ai + 1], 10) || 0;
      const exists = device.ospf.networks.some(n => n.network === orig[1] && n.wildcard === orig[2] && Number(n.area) === area);
      if (!exists) device.ospf.networks.push({ network: orig[1], wildcard: orig[2], area });
      return { output: '' };
    }
    if (cmd === 'router-id') {
      if (!isValidIP(orig[1] || '')) return { output: '% Incomplete command.' };
      device.ospf.routerId = orig[1];
      return { output: '' };
    }
    if (cmd === 'passive-interface') {
      const name = passiveName(orig[1]);
      if (!name) return { output: invalidMsg(raw, orig[1] || orig[0], prompt) };
      if (!Array.isArray(device.ospf.passiveInterfaces)) device.ospf.passiveInterfaces = [];
      if (!device.ospf.passiveInterfaces.includes(name)) device.ospf.passiveInterfaces.push(name);
      return { output: '' };
    }
    if (cmd === 'redistribute') { if (lower[1] === 'static') device.ospf.redistributeStatic = true; return { output: '' }; }
    if (cmd === 'default-information') { device.ospf.defaultInformation = true; return { output: '' }; }
    if (cmd === 'log-adjacency-changes') { device.ospf.logAdjacency = true; return { output: '' }; }
    if (cmd === 'auto-cost' || cmd === 'max-metric' || cmd === 'timers' || cmd === 'area') return { output: '' };
    return { output: invalidMsg(raw, orig[0], prompt) };
  }
  if (session.mode === 'eigrp') {
    if (cmd === 'network') {
      if (!orig[1] || !orig[2]) return { output: '% Incomplete command.' };
      if (!isValidIP(orig[1]) || !isValidIP(orig[2])) return { output: invalidMsg(raw, orig[1], prompt) };
      if (!device.eigrp.networks.some(n => n.network === orig[1] && n.wildcard === orig[2])) {
        device.eigrp.networks.push({ network: orig[1], wildcard: orig[2] });
      }
      return { output: '' };
    }
    if (cmd === 'passive-interface') {
      const name = passiveName(orig[1]);
      if (!name) return { output: invalidMsg(raw, orig[1] || orig[0], prompt) };
      if (!Array.isArray(device.eigrp.passiveInterfaces)) device.eigrp.passiveInterfaces = [];
      if (!device.eigrp.passiveInterfaces.includes(name)) device.eigrp.passiveInterfaces.push(name);
      return { output: '' };
    }
    if (cmd === 'redistribute') { if (lower[1] === 'static') device.eigrp.redistributeStatic = true; return { output: '' }; }
    if (cmd === 'default-information') { device.eigrp.defaultInformation = true; return { output: '' }; }
    return { output: invalidMsg(raw, orig[0], prompt) };
  }
  if (session.mode === 'bgp') {
    if (cmd === 'neighbor') {
      if (!isValidIP(orig[1] || '')) return { output: '% Incomplete command.' };
      const raIdx = lower.indexOf('remote-as');
      const remoteAs = raIdx >= 0 ? parseInt(orig[raIdx + 1], 10) : NaN;
      if (!Number.isFinite(remoteAs)) return { output: '% Incomplete command.' };
      if (!Array.isArray(device.bgp.neighbors)) device.bgp.neighbors = [];
      const ex = device.bgp.neighbors.find(n => n.ip === orig[1]);
      if (ex) ex.remoteAs = remoteAs;
      else device.bgp.neighbors.push({ ip: orig[1], remoteAs });
      return { output: '' };
    }
    if (cmd === 'network') {
      if (!orig[1] || !isValidIP(orig[1])) return { output: '% Incomplete command.' };
      const mi = lower.indexOf('mask');
      const mask = mi >= 0 ? orig[mi + 1] || '' : '';
      if (!isValidIP(mask)) return { output: '% Incomplete command.' };
      if (!Array.isArray(device.bgp.networks)) device.bgp.networks = [];
      if (!device.bgp.networks.some(n => n.network === orig[1] && n.mask === mask)) {
        device.bgp.networks.push({ network: orig[1], mask });
      }
      return { output: '' };
    }
    if (cmd === 'router-id') {
      if (!isValidIP(orig[1] || '')) return { output: '% Incomplete command.' };
      device.bgp.routerId = orig[1];
      return { output: '' };
    }
    if (cmd === 'redistribute') { if (lower[1] === 'static') device.bgp.redistributeStatic = true; return { output: '' }; }
    return { output: invalidMsg(raw, orig[0], prompt) };
  }
  if (session.mode === 'line') {
    if (!device.lineVty) device.lineVty = { password: '', transport: '' };
    if (cmd === 'password') { device.lineVty.password = orig.slice(1).join(' '); return { output: '' }; }
    if (cmd === 'login') return { output: '' };
    if (cmd === 'transport') { device.lineVty.transport = orig.slice(2).join(' ') || orig[1] || ''; return { output: '' }; }
    if (cmd === 'exec-timeout' || cmd === 'logging' || cmd === 'synchronous') return { output: '' };
    return { output: invalidMsg(raw, orig[0], prompt) };
  }

  // ---- 전역 모드 (L3) ----
  if (session.mode === 'global') {
    if (cmd === 'ip') {
      if (!lower[1]) return { output: '% Incomplete command.' };
      const rig = resolveKeyword(lower[1], ['access-list', 'classless', 'default-gateway', 'domain-lookup', 'host', 'nat', 'route', 'routing']);
      if (rig.status === 'ambiguous') return { output: ambiguousMsg(orig[1]) };
      if (rig.status !== 'ok') return { output: invalidMsg(raw, orig[1], prompt) };
      if (rig.value === 'routing') { device.ipRouting = true; return { output: '' }; }
      if (rig.value === 'route') {
        const [net, mask, nh] = [orig[2], orig[3], orig[4]];
        if (!net || !mask || !nh) return { output: '% Incomplete command.' };
        if (!isValidIP(net) || !isValidMask(mask)) return { output: invalidMsg(raw, orig[2], prompt) };
        const ad = orig[5] ? (parseInt(orig[5], 10) || 1) : 1;
        if (isValidIP(nh)) {
          const existing = (device.staticRoutes || []).find(s => s.network === net && s.mask === mask && s.nextHop === nh && !s.ifaceName);
          if (existing) existing.ad = ad;
          else device.staticRoutes.push({ network: net, mask, nextHop: nh, ad });
          return { output: '' };
        }
        let ifaceName = null;
        if (/^vlan\d+$/i.test(nh)) ifaceName = `Vlan${nh.replace(/[^0-9]/g, '')}`;
        else {
          const port = resolveSwitchPort(device, nh);
          if (port) ifaceName = port.name;
        }
        if (!ifaceName) return { output: invalidMsg(raw, orig[4], prompt) };
        const existing = (device.staticRoutes || []).find(s => s.network === net && s.mask === mask && s.ifaceName === ifaceName);
        if (existing) existing.ad = ad;
        else device.staticRoutes.push({ network: net, mask, nextHop: '', ifaceName, ad });
        return { output: '' };
      }
      if (rig.value === 'domain-lookup') { device.domainLookup = true; return { output: '' }; }
      if (rig.value === 'classless') { device.classless = true; return { output: '' }; }
      if (rig.value === 'default-gateway') {
        if (!isValidIP(orig[2] || '')) return { output: '% Incomplete command.' };
        if (!device.net) device.net = { ip: '', mask: '', gateway: '' };
        device.net.gateway = orig[2];
        return { output: '' };
      }
      if (rig.value === 'host') {
        if (!orig[2] || !isValidIP(orig[3] || '')) return { output: '% Incomplete command.' };
        if (!Array.isArray(device.ipHosts)) device.ipHosts = [];
        const ex = device.ipHosts.find(h => h.name.toLowerCase() === orig[2].toLowerCase());
        if (ex) ex.ip = orig[3];
        else device.ipHosts.push({ name: orig[2], ip: orig[3] });
        return { output: '' };
      }
      if (rig.value === 'access-list') {
        if (!lower[2] || !orig[3]) return { output: '% Incomplete command.' };
        const rt = resolveKeyword(lower[2], ['extended', 'standard']);
        if (rt.status !== 'ok') return { output: invalidMsg(raw, orig[2], prompt) };
        findOrCreateAcl(device, { name: orig[3], type: rt.value });
        session.mode = rt.value === 'standard' ? 'acl-std' : 'acl-ext';
        session.aclName = orig[3];
        return { output: '' };
      }
      if (rig.value === 'nat') {
        if (lower[2] !== 'inside' || lower[3] !== 'source') return { output: invalidMsg(raw, orig[2] || orig[1], prompt) };
        if (!Array.isArray(device.natRules)) device.natRules = [];
        if (lower[4] === 'static') {
          if (!isValidIP(orig[5] || '') || !isValidIP(orig[6] || '')) return { output: '% Incomplete command.' };
          const ex = device.natRules.find(r => r.type === 'static' && r.local === orig[5]);
          if (ex) ex.global = orig[6];
          else device.natRules.push({ type: 'static', local: orig[5], global: orig[6] });
          return { output: '' };
        }
        if (lower[4] === 'list') {
          const listName = orig[5];
          const ifaceIdx = lower.indexOf('interface');
          let ifaceName = null;
          if (ifaceIdx >= 0 && orig[ifaceIdx + 1]) {
            ifaceName = /^vlan\d+$/i.test(orig[ifaceIdx + 1]) ? `Vlan${orig[ifaceIdx + 1].replace(/[^0-9]/g, '')}` : resolveSwitchPort(device, orig[ifaceIdx + 1])?.name || null;
          }
          if (!listName || !ifaceName) return { output: '% Incomplete command.' };
          if (!lower.includes('overload')) return { output: '% Incomplete command.' };
          const existing = device.natRules.find(r => r.type === 'overload' && String(r.list) === String(listName) && r.ifaceName === ifaceName);
          if (!existing) device.natRules.push({ type: 'overload', list: listName, ifaceName });
          return { output: '' };
        }
        return { output: invalidMsg(raw, orig[4] || orig[1], prompt) };
      }
      return { output: invalidMsg(raw, orig[1] || orig[0], prompt) };
    }
    if (cmd === 'router') {
      if (!lower[1]) return { output: '% Incomplete command.' };
      const rr = resolveKeyword(lower[1], ['bgp', 'eigrp', 'ospf', 'rip']);
      if (rr.status === 'ambiguous') return { output: ambiguousMsg(orig[1]) };
      if (rr.status !== 'ok') return { output: invalidMsg(raw, orig[1], prompt) };
      if (rr.value === 'rip') {
        if (!device.rip) device.rip = { enabled: false, version: 2, networks: [], autoSummary: true, passiveInterfaces: [] };
        device.rip.enabled = true;
        session.mode = 'rip'; session.proto = 'rip';
        return { output: '' };
      }
      if (rr.value === 'ospf') {
        const pid = parseInt(orig[2], 10) || 1;
        if (!device.ospf) device.ospf = { enabled: false, pid: 1, routerId: '', networks: [], passiveInterfaces: [] };
        device.ospf.enabled = true; device.ospf.pid = pid;
        session.mode = 'ospf'; session.proto = 'ospf'; session.pid = pid;
        return { output: '' };
      }
      if (rr.value === 'eigrp') {
        const as = parseInt(orig[2], 10) || 100;
        if (!device.eigrp) device.eigrp = { enabled: false, as: 100, networks: [], passiveInterfaces: [] };
        device.eigrp.enabled = true; device.eigrp.as = as;
        session.mode = 'eigrp'; session.proto = 'eigrp'; session.pid = as;
        return { output: '' };
      }
      if (rr.value === 'bgp') {
        const as = parseInt(orig[2], 10) || 65001;
        if (!device.bgp) device.bgp = { enabled: false, as: 65001, neighbors: [], networks: [] };
        device.bgp.enabled = true; device.bgp.as = as;
        session.mode = 'bgp'; session.proto = 'bgp'; session.pid = as;
        return { output: '' };
      }
      return { output: invalidMsg(raw, orig[1], prompt) };
    }
    if (cmd === 'access-list') {
      if (!orig[1]) return { output: '% Incomplete command.' };
      const num = parseInt(orig[1], 10);
      if (!Number.isFinite(num) || num < 1 || num > 199 || String(num) !== orig[1]) {
        return { output: invalidMsg(raw, orig[1], prompt) };
      }
      const type = num <= 99 ? 'standard' : 'extended';
      const rule = parseAclRule(orig.slice(2), type === 'extended');
      if (!rule) return { output: invalidMsg(raw, orig[2] || orig[1], prompt) };
      const acl = findOrCreateAcl(device, { name: String(num), id: num, type });
      acl.rules.push(rule);
      return { output: '' };
    }
    if (cmd === 'banner') {
      const rb = lower[1] ? resolveKeyword(lower[1], ['exec', 'login', 'motd']) : null;
      if (!lower[1] || rb?.status !== 'ok') return { output: invalidMsg(raw, orig[1] || orig[0], prompt) };
      let text = orig.slice(2).join(' ');
      if (text.length >= 2 && text[0] === text[text.length - 1] && !/[A-Za-z0-9]/.test(text[0])) {
        text = text.slice(1, -1);
      }
      if (rb.value === 'motd') device.bannerMotd = text;
      return { output: '' };
    }
    if (cmd === 'username') {
      if (!orig[1]) return { output: '% Incomplete command.' };
      if (!Array.isArray(device.usernames)) device.usernames = [];
      let privilege = 1;
      let password = '';
      const pi = lower.indexOf('privilege');
      if (pi >= 0) privilege = parseInt(orig[pi + 1], 10) || 1;
      const wi = lower.indexOf('password');
      if (wi >= 0) password = orig[wi + 1] || '';
      const existing = device.usernames.find(u => u.name === orig[1]);
      if (existing) { existing.privilege = privilege; existing.password = password; }
      else device.usernames.push({ name: orig[1], privilege, password });
      return { output: '' };
    }
    if (cmd === 'mac') {
      if (lower[1] !== 'address-table') return { output: invalidMsg(raw, orig[1] || orig[0], prompt) };
      if (lower[2] === 'notification') return { output: '' };
      if (lower[2] !== 'static') return { output: invalidMsg(raw, orig[2] || orig[1], prompt) };
      const mac = orig[3];
      const vlanIdx = lower.indexOf('vlan');
      const ifaceIdx = lower.indexOf('interface');
      const vlanId = vlanIdx >= 0 ? parseInt(orig[vlanIdx + 1], 10) : 1;
      const port = ifaceIdx >= 0 ? resolveSwitchPort(device, orig[ifaceIdx + 1]) : null;
      if (!mac || !Number.isFinite(vlanId) || !port) return { output: '% Incomplete command.' };
      if (!Array.isArray(device.macStatic)) device.macStatic = [];
      const ex = device.macStatic.find(e => e.mac.toUpperCase() === mac.toUpperCase() && e.vlan === vlanId);
      if (ex) ex.portName = port.name;
      else device.macStatic.push({ mac: mac.toUpperCase(), vlan: vlanId, portName: port.name });
      return { output: '' };
    }
    if (cmd === 'spanning-tree') {
      if (!device.spanningTree) device.spanningTree = { enabled: true, mode: 'pvst', priority: 32768, priorities: {} };
      if (lower[1] === 'mode') {
        const r = lower[2] ? resolveKeyword(lower[2], ['mst', 'pvst', 'rapid-pvst', 'rstp']) : null;
        if (r?.status !== 'ok') return { output: invalidMsg(raw, orig[2] || orig[1], prompt) };
        device.spanningTree.mode = r.value === 'rapid-pvst' ? 'rstp' : r.value;
        return { output: '' };
      }
      const r = lower[1] ? resolveKeyword(lower[1], ['vlan']) : null;
      if (r?.status === 'ok') {
        const id = parseInt(orig[2], 10);
        const pi = lower.indexOf('priority');
        if (!Number.isFinite(id) || pi < 0) return { output: '% Incomplete command.' };
        const pri = parseInt(orig[pi + 1], 10);
        if (!Number.isFinite(pri)) return { output: '% Incomplete command.' };
        if (!device.spanningTree.priorities) device.spanningTree.priorities = {};
        device.spanningTree.priorities[id] = pri;
        return { output: '' };
      }
      if (lower[1] === 'priority') {
        const pri = parseInt(orig[2], 10);
        if (Number.isFinite(pri)) device.spanningTree.priority = pri;
        return { output: '' };
      }
      return { output: invalidMsg(raw, orig[1] || orig[0], prompt) };
    }
    if (cmd === 'ntp') return handleNtpCommand(state, device, orig, lower, raw, prompt);
    if (cmd === 'service') return { output: '' };
    return { output: invalidMsg(raw, orig[0], prompt) };
  }

  return { output: invalidMsg(raw, orig[0], prompt) };
}

function executeInternal(state, device, session, raw, inDo) {
  const prompt = promptFor(device, session);
  const trimmed = raw.trim();

  const pendingRes = consumePending(state, device, session, raw, inDo);
  if (pendingRes) return pendingRes;

  if (!trimmed) return { output: '' };

  const tokens = trimmed.split(/\s+/);
  const orig = tokens;
  const lower = tokens.map(t => t.toLowerCase());
  let cmd = lower[0];

  // ? 컨텍스트 도움말 (어디에 있어도)
  const qIdx = tokens.indexOf('?');
  if (qIdx >= 0) return { output: helpForContext(device, session, tokens.slice(0, qIdx)) };

  // 약어 정규화 (NetOS 단축 입력)
  const alias = {
    en: 'enable', dis: 'disable', conf: 'configure', sh: 'show', int: 'interface',
    wr: 'write', trace: 'traceroute', ex: 'exit',
  };
  if (alias[cmd]) cmd = alias[cmd];

  // 첫 토큰 고유 접두사 해석 (모드별 후보 기준, 애매하면 % Ambiguous)
  if (!alias[lower[0]]) {
    const firstCands = [...new Set([...contextualCandidates(device, session, []).map(c => c.name.toLowerCase()), 'show', 'ping', 'traceroute', 'telnet', 'exit', 'end', 'do'])];
    if (!firstCands.includes(cmd)) {
      const r = resolveKeyword(cmd, firstCands);
      if (r.status === 'ok') cmd = r.value;
      else if (r.status === 'ambiguous') return { output: ambiguousMsg(orig[0]) };
    }
  }

  // do <privileged command> (설정 모드)
  if (cmd === 'do') {
    if (session.mode === 'user') return { output: invalidMsg(raw, orig[0], prompt) };
    const savedMode = session.mode; const savedIface = session.ifaceName; const savedProto = session.proto;
    const res = executeInternal(state, device, session, orig.slice(1).join(' '), true);
    session.mode = savedMode; session.ifaceName = savedIface; session.proto = savedProto;
    return res;
  }

  // end
  if (cmd === 'end') {
    if (['global', 'iface', 'rip', 'ospf', 'eigrp', 'bgp', 'line', 'acl-std', 'acl-ext'].includes(session.mode)) {
      session.mode = 'priv'; session.ifaceName = null; session.proto = null; session.aclName = null;
      return { output: '' };
    }
    return { output: invalidMsg(raw, orig[0], prompt) };
  }

  // exit / logout
  if (cmd === 'exit' || cmd === 'logout') {
    if (['iface', 'rip', 'ospf', 'eigrp', 'bgp', 'line', 'acl-std', 'acl-ext'].includes(session.mode)) {
      session.mode = 'global'; session.ifaceName = null; session.proto = null; session.aclName = null;
    } else if (session.mode === 'global') session.mode = 'priv';
    else if (session.mode === 'priv') session.mode = 'user';
    else if (session.mode === 'user') return { output: `${device.hostname} — connection closed.` };
    return { output: '' };
  }

  // enable / disable
  if (cmd === 'enable') {
    if (lower[1] === 'secret' || lower[1] === 'password') {
      if (session.mode !== 'global') return { output: invalidMsg(raw, orig[0], prompt) };
      device.enableSecret = orig.slice(2).join(' ');
      return { output: '' };
    }
    if (session.mode === 'user') session.mode = 'priv';
    return { output: '' };
  }
  if (cmd === 'disable') {
    if (session.mode === 'priv') session.mode = 'user';
    return { output: '' };
  }

  // terminal length 0
  if (cmd === 'terminal') return { output: '' };

  // configure terminal
  if (cmd === 'configure') {
    if (session.mode !== 'priv') return { output: invalidMsg(raw, orig[0], prompt) };
    if (!lower[1]) return { output: '% Incomplete command.' };
    if (lower[1] === 'terminal' || lower[1] === 't') { session.mode = 'global'; return { output: 'Enter configuration commands, one per line.  End with CNTL/Z.' }; }
    return { output: invalidMsg(raw, orig[1], prompt) };
  }

  // hostname (global)
  if (cmd === 'hostname') {
    if (session.mode !== 'global') return { output: invalidMsg(raw, orig[0], prompt) };
    if (!orig[1]) return { output: '% Incomplete command.' };
    device.hostname = orig[1];
    device.label = orig[1];
    return { output: '' };
  }

  // interface (global)
  if (cmd === 'interface') {
    if (session.mode !== 'global') return { output: invalidMsg(raw, orig[0], prompt) };
    if (!orig[1]) return { output: '% Incomplete command.' };
    const iface = resolveInterface(device, orig[1]);
    if (!iface) return { output: `% Invalid interface type and/or assigned "interface" error.` };
    session.mode = 'iface'; session.ifaceName = iface.name;
    return { output: '' };
  }

  // range (CLI에서는 noop)
  if (cmd === 'range') return { output: '' };

  // show 계열 (단축어 해석 포함)
  if (cmd === 'show') {
    if (!lower[1]) return { output: '% Incomplete command.' };
    const showCands = SHOW_SUBS.map(s => s.name);
    const r1 = resolveKeyword(lower[1], showCands);
    if (r1.status === 'ambiguous') return { output: ambiguousMsg(orig[1]) };
    if (r1.status !== 'ok') return { output: invalidMsg(raw, orig[1], prompt) };
    const sub = r1.value;

    const extractIfaceBlock = (cfgText, iface) => {
      const lines = cfgText.split('\n');
      const start = lines.findIndex(l => l === `interface ${iface.name}`);
      if (start < 0) return `% Interface ${iface.name} not found`;
      const out = [lines[start]];
      for (let i = start + 1; i < lines.length; i++) {
        if (lines[i] === '!') break;
        out.push(lines[i]);
      }
      return out.join('\n');
    };

    if (sub === 'running-config' || sub === 'startup-config') {
      const isStartup = sub === 'startup-config';
      if (isStartup && !device.startup) return { output: '% No startup-config present\n(write memory or copy running-config startup-config to save)' };
      const text = renderRunningConfig(device, isStartup ? device.startup : undefined);
      const rIface = lower[2] ? resolveKeyword(lower[2], ['interface']) : null;
      if (rIface?.status === 'ok' && orig[3]) {
        const iface = resolveInterface(device, orig[3]);
        if (!iface) return { output: `% Invalid interface type and/or assigned "interface" error.` };
        return { output: extractIfaceBlock(text, iface) };
      }
      return { output: text };
    }
    if (sub === 'version') return { output: showVersionText(device) };
    if (sub === 'interfaces') {
      return { output: showInterfacesText(state, device, orig[2] && resolveInterface(device, orig[2]) ? orig[2] : undefined) };
    }
    if (sub === 'interface') {
      // show interface brief 는 비표준이지만 PT 편의상 허용
      return { output: showIpInterfaceBrief(state, device) };
    }
    if (sub === 'arp') return { output: showArpText(state, device) };
    if (sub === 'history') return { output: session.history.map((h, i) => `  ${i + 1}  ${h}`).join('\n') || '(no history)' };
    if (sub === 'clock') {
      const d = clockNowFor(device);
      const pad = (n) => String(n).padStart(2, '0');
      return { output: `*${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${String(d.getMilliseconds()).padStart(3, '0')} UTC ${d.toUTCString().slice(0, 16)}` };
    }
    if (sub === 'access-lists') return { output: showAccessListsText(device) };
    if (sub === 'cdp') {
      const detail = lower[3] === 'detail' || lower[2] === 'detail';
      return { output: showCdpText(state, device, detail) };
    }
    if (sub === 'ntp') return { output: showNtpStatusText(device) };
    if (sub === 'clock') {
      const d = clockNowFor(device);
      const pad = (n) => String(n).padStart(2, '0');
      return { output: `*${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${String(d.getMilliseconds()).padStart(3, '0')} UTC ${d.toUTCString().slice(0, 16)}` };
    }
    if (sub === 'ip') {
      if (!lower[2]) return { output: '% Incomplete command.' };
      const ipCands = SHOW_IP_SUBS.map(s => s.name);
      const r2 = resolveKeyword(lower[2], ipCands);
      if (r2.status === 'ambiguous') return { output: ambiguousMsg(orig[2]) };
      if (r2.status !== 'ok') return { output: invalidMsg(raw, orig[2], prompt) };
      const sub2 = r2.value;
      if (sub2 === 'route') {
        if (!lower[3]) return { output: showIpRouteText(state, device) };
        const routeCands = ['bgp', 'connected', 'eigrp', 'ospf', 'rip', 'static', 'summary'];
        const rr = resolveKeyword(lower[3], routeCands);
        if (rr.status === 'ok' && rr.value === 'summary') {
          const table = computeRoutingTable(state, device);
          const counts = {};
          for (const r of table) counts[r.type] = (counts[r.type] || 0) + 1;
          return { output: [`IP routing table: ${table.length} routes`, ...Object.entries(counts).map(([k, v]) => `  ${k}: ${v}`)].join('\n') };
        }
        if (rr.status === 'ok') return { output: showIpRouteText(state, device, rr.value) };
        if (isValidIP(orig[3])) {
          const route = lookupRoute(state, device, orig[3]);
          if (!route) return { output: `% Routing entry not found for ${orig[3]}` };
          return { output: `Routing entry for ${route.network}/${route.prefixLen}\n  Known via "${({ C: 'connected', L: 'local', S: 'static', R: 'rip', O: 'ospf', D: 'eigrp', B: 'bgp' })[route.type] || route.type}", distance ${route.ad}, metric ${route.metric}\n  Routing descriptor blocks:\n  ${route.nextHop ? `* ${route.nextHop}, from ${route.nextHop}` : `* directly connected, via ${route.ifaceName}`}` };
        }
        return { output: invalidMsg(raw, orig[3], prompt) };
      }
      if (sub2 === 'interface') {
        if (lower[3] === 'brief') return { output: showIpInterfaceBrief(state, device) };
        if (orig[3]) {
          const iface = resolveInterface(device, orig[3]);
          if (!iface) return { output: `% Invalid interface type and/or assigned "interface" error.` };
          return { output: showInterfacesText(state, device, orig[3]) };
        }
        return { output: showIpInterfaceBrief(state, device) };
      }
      if (sub2 === 'arp') return { output: showArpText(state, device) };
      if (sub2 === 'protocols') return { output: showIpProtocolsText(state, device) };
      if (sub2 === 'ospf') {
        const r3 = lower[3] ? resolveKeyword(lower[3], ['database', 'interface', 'neighbor']) : null;
        if (r3?.status === 'ambiguous') return { output: ambiguousMsg(orig[3]) };
        if (r3?.status === 'ok' && r3.value === 'neighbor') return { output: showOspfNeighborsText(state, device) };
        if (r3?.status === 'ok' && r3.value === 'database') {
          const table = computeRoutingTable(state, device).filter(r => r.type === 'O');
          return { output: table.length ? table.map(r => `OSPF /${r.prefixLen} ${r.network} via ${r.nextHop} cost ${r.metric}`).join('\n') : '(OSPF database is empty)' };
        }
        if (r3?.status === 'ok' && r3.value === 'interface') {
          if (orig[4]) {
            const iface = resolveInterface(device, orig[4]);
            if (!iface) return { output: `% Invalid interface type and/or assigned "interface" error.` };
            const area = ospfAreaForInterface(device, iface);
            if (area === null) return { output: `${iface.name}: OSPF is not enabled on this interface` };
            return { output: `${iface.name} is up, line protocol is up\n  Internet Address ${iface.ip || 'unassigned'}, Interface ID 0, Area ${area}\n  Cost: 1, State: ${(() => { const n = directRouterNeighbors(state, device).filter(x => x.myIface.name === iface.name).length; return n > 0 ? 'DR' : 'WAITING'; })()}` };
          }
          return { output: showOspfText(state, device) };
        }
        return { output: showOspfText(state, device) };
      }
      if (sub2 === 'rip') {
        const r3 = lower[3] ? resolveKeyword(lower[3], ['database']) : null;
        if (r3?.status === 'ok') return { output: showRipDatabaseText(state, device) };
        return { output: showIpProtocolsText(state, device) };
      }
      if (sub2 === 'eigrp') {
        const r3 = lower[3] ? resolveKeyword(lower[3], ['interfaces', 'neighbors', 'topology']) : null;
        if (r3?.status === 'ambiguous') return { output: ambiguousMsg(orig[3]) };
        if (r3?.status === 'ok' && r3.value === 'neighbors') return { output: showEigrpNeighborsText(state, device) };
        if (r3?.status === 'ok' && r3.value === 'topology') {
          const table = computeRoutingTable(state, device).filter(r => r.type === 'D');
          return { output: table.length ? table.map(r => `P ${r.network}/${r.prefixLen} via ${r.nextHop} (${r.metric})`).join('\n') : '(EIGRP topology is empty)' };
        }
        return { output: showEigrpNeighborsText(state, device) };
      }
      if (sub2 === 'bgp') {
        if (!device.bgp?.enabled) return { output: '% BGP is not enabled on this router' };
        const r3 = lower[3] ? resolveKeyword(lower[3], ['neighbors', 'summary']) : null;
        if (r3?.status === 'ok' && r3.value === 'neighbors') {
          return { output: (device.bgp.neighbors || []).map(nb => `Neighbor ${nb.ip} remote-as ${nb.remoteAs}\n  BGP state = Established`).join('\n') || '(no BGP neighbors)' };
        }
        return { output: showBgpText(state, device) };
      }
      if (sub2 === 'nat') {
        const r3 = lower[3] ? resolveKeyword(lower[3], ['statistics', 'translations']) : null;
        if (r3?.status === 'ok' && r3.value === 'statistics') {
          const n = (device._natTranslations || []).length;
          return { output: `Total active translations: ${n}\nHits: ${n}\nMisses: 0` };
        }
        return { output: showNatTranslationsText(device) };
      }
      return { output: invalidMsg(raw, orig[2], prompt) };
    }
    return { output: invalidMsg(raw, orig[1], prompt) };
  }

  // ping (인자 없으면 확장 ping 대화형)
  if (cmd === 'ping') {
    if (!orig[1]) {
      session.pending = { type: 'ping', step: 0, answers: {} };
      return { output: '' };
    }
    return runPingCommand(state, device, orig[1], 5, 100);
  }

  // telnet
  if (cmd === 'telnet') {
    if (!orig[1]) return { output: '% Incomplete command.' };
    const dst = resolveTargetIP(state, device, orig[1]);
    if (!dst) return { output: `% Unknown host or invalid IP address: ${orig[1]}` };
    const trace = tcpConnect(state, device.id, dst, 23, 49152);
    const prefix = [`Trying ${dst}...`];
    const suffix = trace.success
      ? [`Escape sequence is 'Ctrl-^X'.`, `[Connected to ${dst}]`]
      : [trace.reason === 'tcp-rst' ? '% Connection refused by remote host' : '% Connection timed out; destination host unreachable'];
    return {
      output: [...prefix, ...suffix].join('\n'),
      meta: { pingInfo: { prefix, suffix, trace, dstIP: dst } },
    };
  }

  // traceroute
  if (cmd === 'traceroute') {
    if (!orig[1]) return { output: 'Usage: traceroute <A.B.C.D>' };
    const dst = resolveTargetIP(state, device, orig[1]);
    if (!dst) return { output: `% Unknown host or invalid IP address: ${orig[1]}` };
    const tr = tracerouteTrace(state, device.id, dst, 15);
    const animTrace = pingTrace(state, device.id, dst);
    const prefix = ['Type escape sequence to abort.', `Tracing the route to ${dst}`, ''];
    const suffix = tr.hops.map(h =>
      h.status === 'timeout' ? `  ${h.ttl}  * * *` : `  ${h.ttl}  ${h.ip}  1 msec`);
    return {
      output: [...prefix, ...suffix].join('\n'),
      meta: { traceInfo: { prefix, suffix, trace: animTrace, dstIP: dst } },
    };
  }

  // copy / write / erase / reload
  if (cmd === 'copy') {
    if (session.mode === 'user') return { output: invalidMsg(raw, orig[0], prompt) };
    if (!lower[1] || !lower[2]) return { output: '% Incomplete command.' };
    const fileCands = ['flash', 'running-config', 'startup-config', 'tftp'];
    const srcR = resolveKeyword(lower[1], fileCands);
    const dstR = resolveKeyword(lower[2], fileCands);
    if (srcR.status === 'ambiguous') return { output: ambiguousMsg(orig[1]) };
    if (dstR.status === 'ambiguous') return { output: ambiguousMsg(orig[2]) };
    if (srcR.status !== 'ok') return { output: invalidMsg(raw, orig[1], prompt) };
    if (dstR.status !== 'ok') return { output: invalidMsg(raw, orig[2], prompt) };
    if (srcR.value === 'running-config' && dstR.value === 'startup-config') {
      saveStartupConfig(device);
      return { output: 'Building configuration...\n[OK]' };
    }
    if (srcR.value === 'startup-config' && dstR.value === 'running-config') {
      if (!device.startup) return { output: '% startup-config not present' };
      applyStartupSnapshot(device, device.startup);
      return { output: 'Building configuration...\n[OK]' };
    }
    return { output: `% Copy from ${srcR.value} to ${dstR.value} is not supported in this simulator` };
  }
  if (cmd === 'write') {
    if (session.mode === 'user') return { output: invalidMsg(raw, orig[0], prompt) };
    saveStartupConfig(device);
    return { output: 'Building configuration...\n[OK]' };
  }
  if (cmd === 'erase') {
    if (session.mode !== 'priv') return { output: invalidMsg(raw, orig[0], prompt) };
    const r = lower[1] ? resolveKeyword(lower[1], ['nvram:', 'startup-config']) : null;
    if (!lower[1]) return { output: '% Incomplete command.' };
    if (r.status !== 'ok') return { output: invalidMsg(raw, orig[1], prompt) };
    session.pending = { type: 'erase' };
    return { output: 'Erasing the nvram filesystem will erase all configuration files!  Continue?' };
  }
  if (cmd === 'reload') {
    if (session.mode !== 'priv') return { output: invalidMsg(raw, orig[0], prompt) };
    session.pending = { type: 'reload' };
    return { output: 'Proceed with reload?' };
  }
  if (cmd === 'clock') {
    if (session.mode !== 'priv') return { output: invalidMsg(raw, orig[0], prompt) };
    return handleClockSet(device, orig, lower, raw, prompt);
  }

  // debug / undebug
  if (cmd === 'debug' || cmd === 'undebug') {
    if (session.mode === 'user') return { output: invalidMsg(raw, orig[0], prompt) };
    if (!device.debug) device.debug = [];
    const turnOn = cmd === 'debug';
    const all = lower[1] === 'all' || !lower[1];
    if (all) {
      device.debug = turnOn ? ['ip packet', 'ip routing'] : [];
      return { output: turnOn ? 'All debugging is on' : '% All debug information disabled' };
    }
    const r = resolveKeyword(lower[1], ['ip']);
    if (r.status !== 'ok') return { output: invalidMsg(raw, orig[1], prompt) };
    const r2 = lower[2] ? resolveKeyword(lower[2], ['packet', 'routing']) : null;
    if (!lower[2] || r2.status !== 'ok') return { output: '% Incomplete command.' };
    const flag = `ip ${r2.value}`;
    if (turnOn) {
      if (!device.debug.includes(flag)) device.debug.push(flag);
      return { output: r2.value === 'packet' ? 'IP packet event debugging is on' : 'IP routing debugging is on' };
    }
    device.debug = device.debug.filter(f => f !== flag);
    return { output: '% IP debug disabled' };
  }

  // clear
  if (cmd === 'clear') {
    const r = lower[1] ? resolveKeyword(lower[1], ['arp', 'counters', 'ip']) : null;
    if (r?.status === 'ok' && r.value === 'arp') device.arpCache = {};
    return { output: '' };
  }

  // ---- no 명령 ----
  if (cmd === 'no') {
    let second = lower[1];
    if (!second) return { output: '% Incomplete command.' };
    {
      const normNo = normalizeNoSecond(device, session, lower);
      if (normNo.ambiguous) return { output: ambiguousMsg(orig[1]) };
      second = normNo.second;
    }
    const removePassive = (proto, token) => {
      const cfg = device[proto];
      if (!cfg || !Array.isArray(cfg.passiveInterfaces)) return;
      const iface = token ? resolveInterface(device, token) : null;
      const name = iface ? iface.name : token;
      cfg.passiveInterfaces = cfg.passiveInterfaces.filter(p => p !== name && (!iface || p !== iface.short));
    };

    if (session.mode === 'iface') {
      const iface = getInterface(device, session.ifaceName);
      if (!iface) return { output: invalidMsg(raw, orig[0], prompt) };
      if (second === 'shutdown') { iface.shutdown = false; return { output: '' }; }
      if (second === 'description') { iface.description = ''; return { output: '' }; }
      if (second === 'bandwidth') { iface.bandwidth = 1000000; return { output: '' }; }
      if (second === 'duplex') { iface.duplex = ''; return { output: '' }; }
      if (second === 'speed') { iface.speed = ''; return { output: '' }; }
      if (second === 'mtu') { iface.mtu = ''; return { output: '' }; }
      if (second === 'ip') {
        if (lower[2] === 'address') { iface.ip = ''; iface.mask = ''; return { output: '' }; }
        if (lower[2] === 'ospf') { iface.ospf = null; return { output: '' }; }
        if (lower[2] === 'access-group') {
          const dir = lower[4];
          if (dir === 'in') iface.aclIn = '';
          else if (dir === 'out') iface.aclOut = '';
          else { iface.aclIn = ''; iface.aclOut = ''; }
          return { output: '' };
        }
        if (lower[2] === 'nat') { iface.natRole = ''; return { output: '' }; }
      }
      return { output: invalidMsg(raw, orig[1], prompt) };
    }
    if (session.mode === 'global') {
      if (second === 'hostname') {
        device.hostname = device._defaultHostname || device.hostname;
        device.label = device.hostname;
        return { output: '' };
      }
      if (second === 'banner') { device.bannerMotd = ''; return { output: '' }; }
      if (second === 'enable') { device.enableSecret = ''; return { output: '' }; }
      if (second === 'ntp') {
        if (lower[2] === 'server') {
          const ip = resolveTargetIP(state, device, orig[3]);
          device.ntpServers = (device.ntpServers || []).filter(x => x !== ip && x !== orig[3]);
          return { output: '' };
        }
        if (lower[2] === 'master') { delete device.ntpMaster; return { output: '' }; }
        return { output: invalidMsg(raw, orig[1], prompt) };
      }
      if (second === 'username') {
        device.usernames = (device.usernames || []).filter(u => u.name !== orig[2]);
        return { output: '' };
      }
      if (second === 'access-list') {
        const key = orig[2];
        device.acls = (device.acls || []).filter(a => String(a.id) !== String(key) && String(a.name) !== String(key));
        return { output: '' };
      }
      if (second === 'ip') {
        if (lower[2] === 'route') {
          const [net, mask, nh] = [orig[2], orig[3], orig[4]];
          device.staticRoutes = (device.staticRoutes || []).filter(s =>
            !(s.network === net && s.mask === mask && (s.nextHop === nh || s.ifaceName === nh || resolveRouterInterface(device, nh)?.name === s.ifaceName)));
          return { output: '' };
        }
        if (lower[2] === 'domain-lookup') { device.domainLookup = true; return { output: '' }; }
        if (lower[2] === 'classless') { device.classless = false; return { output: '' }; }
        if (lower[2] === 'host') {
          device.ipHosts = (device.ipHosts || []).filter(h => h.name.toLowerCase() !== String(orig[3] || '').toLowerCase());
          return { output: '' };
        }
        if (lower[2] === 'nat' && lower[3] === 'inside' && lower[4] === 'source') {
          if (lower[5] === 'static') {
            device.natRules = (device.natRules || []).filter(r => !(r.type === 'static' && r.local === orig[6]));
          } else {
            device.natRules = (device.natRules || []).filter(r => !(r.type === 'overload' && String(r.list) === String(orig[6])));
          }
          return { output: '' };
        }
        return { output: invalidMsg(raw, orig[1], prompt) };
      }
      if (second === 'router') {
        const pr = lower[2] ? resolveKeyword(lower[2], ['bgp', 'eigrp', 'ospf', 'rip']) : null;
        if (pr?.status === 'ok') {
          if (pr.value === 'rip') device.rip.enabled = false;
          if (pr.value === 'ospf') device.ospf.enabled = false;
          if (pr.value === 'eigrp' && device.eigrp) device.eigrp.enabled = false;
          if (pr.value === 'bgp' && device.bgp) device.bgp.enabled = false;
          return { output: '' };
        }
        return { output: pr?.status === 'ambiguous' ? ambiguousMsg(orig[2]) : invalidMsg(raw, orig[2] || orig[1], prompt) };
      }
      return { output: invalidMsg(raw, orig[1], prompt) };
    }
    if (session.mode === 'rip') {
      if (second === 'network' && orig[2]) { device.rip.networks = device.rip.networks.filter(n => n !== orig[2]); return { output: '' }; }
      if (second === 'auto-summary') { device.rip.autoSummary = true; return { output: '' }; }
      if (second === 'passive-interface') { removePassive('rip', orig[2]); return { output: '' }; }
      if (second === 'redistribute') { device.rip.redistributeStatic = false; return { output: '' }; }
      if (second === 'default-information') { device.rip.defaultInformation = false; return { output: '' }; }
      if (second === 'version') { device.rip.version = 2; return { output: '' }; }
      if (second === 'neighbor') { if (device.rip.neighbors) device.rip.neighbors = device.rip.neighbors.filter(n => n.ip !== orig[2]); return { output: '' }; }
      return { output: invalidMsg(raw, orig[1], prompt) };
    }
    if (session.mode === 'ospf') {
      if (second === 'network' && orig[2]) { device.ospf.networks = device.ospf.networks.filter(n => n.network !== orig[2]); return { output: '' }; }
      if (second === 'router-id') { device.ospf.routerId = ''; return { output: '' }; }
      if (second === 'passive-interface') { removePassive('ospf', orig[2]); return { output: '' }; }
      if (second === 'redistribute') { device.ospf.redistributeStatic = false; return { output: '' }; }
      if (second === 'default-information') { device.ospf.defaultInformation = false; return { output: '' }; }
      if (second === 'log-adjacency-changes') { device.ospf.logAdjacency = false; return { output: '' }; }
      return { output: invalidMsg(raw, orig[1], prompt) };
    }
    if (session.mode === 'eigrp') {
      if (second === 'network' && orig[2]) {
        device.eigrp.networks = device.eigrp.networks.filter(n => !(n.network === orig[2] && (orig[3] ? n.wildcard === orig[3] : true)));
        return { output: '' };
      }
      if (second === 'passive-interface') { removePassive('eigrp', orig[2]); return { output: '' }; }
      if (second === 'redistribute') { device.eigrp.redistributeStatic = false; return { output: '' }; }
      if (second === 'default-information') { device.eigrp.defaultInformation = false; return { output: '' }; }
      return { output: invalidMsg(raw, orig[1], prompt) };
    }
    if (session.mode === 'bgp') {
      if (second === 'neighbor' && orig[2]) { device.bgp.neighbors = (device.bgp.neighbors || []).filter(n => n.ip !== orig[2]); return { output: '' }; }
      if (second === 'network' && orig[2]) { device.bgp.networks = (device.bgp.networks || []).filter(n => n.network !== orig[2]); return { output: '' }; }
      if (second === 'redistribute') { device.bgp.redistributeStatic = false; return { output: '' }; }
      if (second === 'router-id') { device.bgp.routerId = ''; return { output: '' }; }
      return { output: invalidMsg(raw, orig[1], prompt) };
    }
    if (session.mode === 'line') {
      if (!device.lineVty) device.lineVty = { password: '', transport: '' };
      if (second === 'password') { device.lineVty.password = ''; return { output: '' }; }
      if (second === 'login') { device.lineVty.login = false; return { output: '' }; }
      if (second === 'transport') { device.lineVty.transport = ''; return { output: '' }; }
      return { output: invalidMsg(raw, orig[1], prompt) };
    }
    if (session.mode === 'acl-std' || session.mode === 'acl-ext') {
      const acl = (device.acls || []).find(a => String(a.name) === String(session.aclName));
      if (acl && (lower[1] === 'permit' || lower[1] === 'deny')) {
        const rule = parseAclRule(orig.slice(1), session.mode === 'acl-ext');
        if (rule) {
          const key = formatAclRule(rule);
          acl.rules = acl.rules.filter(r => formatAclRule(r) !== key);
          return { output: '' };
        }
      }
      return { output: invalidMsg(raw, orig[1] || orig[0], prompt) };
    }
    if (session.mode === 'priv' || session.mode === 'global') {
      if (second === 'debug') {
        if (!lower[2] || lower[2] === 'all') device.debug = [];
        else if (lower[2] === 'ip') device.debug = (device.debug || []).filter(f => f !== `ip ${lower[3] || ''}`);
        return { output: '% All debug information disabled' };
      }
    }
    return { output: invalidMsg(raw, orig[0], prompt) };
  }

  // ---- 인터페이스 서브모드 ----
  if (session.mode === 'iface') {
    const iface = getInterface(device, session.ifaceName);
    if (!iface) { session.mode = 'global'; return { output: invalidMsg(raw, orig[0], prompt) }; }
    if (cmd === 'shutdown') { iface.shutdown = true; return { output: '' }; }
    if (cmd === 'description') { iface.description = orig.slice(1).join(' '); return { output: '' }; }
    if (cmd === 'bandwidth') {
      const v = parseInt(orig[1], 10);
      if (!Number.isFinite(v)) return { output: '% Incomplete command.' };
      iface.bandwidth = v; return { output: '' };
    }
    if (cmd === 'duplex') {
      const r = lower[1] ? resolveKeyword(lower[1], ['auto', 'full', 'half']) : null;
      if (!lower[1]) return { output: '% Incomplete command.' };
      if (r.status === 'ambiguous') return { output: ambiguousMsg(orig[1]) };
      if (r.status !== 'ok') return { output: invalidMsg(raw, orig[1], prompt) };
      iface.duplex = r.value; return { output: '' };
    }
    if (cmd === 'speed') {
      const v = orig[1] ? String(parseInt(orig[1], 10)) : '';
      if (!v || v === 'NaN') return { output: '% Incomplete command.' };
      iface.speed = v; return { output: '' };
    }
    if (cmd === 'mtu') {
      const v = parseInt(orig[1], 10);
      if (!Number.isFinite(v)) return { output: '% Incomplete command.' };
      iface.mtu = String(v); return { output: '' };
    }
    if (cmd === 'ip') {
      const ipCands = ['access-group', 'address', 'mtu', 'nat', 'ospf'];
      if (!lower[1]) return { output: '% Incomplete command.' };
      const ri = resolveKeyword(lower[1], ipCands);
      if (ri.status === 'ambiguous') return { output: ambiguousMsg(orig[1]) };
      if (ri.status !== 'ok') return { output: invalidMsg(raw, orig[1], prompt) };
      if (ri.value === 'address') {
        if (!orig[2] || !orig[3]) return { output: '% Incomplete command.' };
        if (!isValidIP(orig[2])) return { output: invalidMsg(raw, orig[2], prompt) };
        if (!isValidMask(orig[3])) return { output: `% Bad mask ${orig[3]} for address ${orig[2]}` };
        iface.ip = orig[2]; iface.mask = orig[3];
        return { output: '' };
      }
      if (ri.value === 'ospf') {
        // ip ospf <pid> area <n>
        const pid = parseInt(orig[2], 10) || 1;
        const ai = lower.indexOf('area');
        const area = ai >= 0 && orig[ai + 1] !== undefined ? (parseInt(orig[ai + 1], 10) || 0) : 0;
        iface.ospf = { pid, area };
        if (!device.ospf) device.ospf = { enabled: false, pid: 1, routerId: '', networks: [] };
        device.ospf.enabled = true;
        device.ospf.pid = pid;
        return { output: '' };
      }
      if (ri.value === 'access-group') {
        if (!orig[2] || !orig[3]) return { output: '% Incomplete command.' };
        const rd = resolveKeyword(lower[3], ['in', 'out']);
        if (rd.status !== 'ok') return { output: invalidMsg(raw, orig[3], prompt) };
        if (rd.value === 'in') iface.aclIn = orig[2];
        else iface.aclOut = orig[2];
        return { output: '' };
      }
      if (ri.value === 'nat') {
        const r = lower[2] ? resolveKeyword(lower[2], ['inside', 'outside']) : null;
        if (!lower[2]) return { output: '% Incomplete command.' };
        if (r.status !== 'ok') return { output: invalidMsg(raw, orig[2], prompt) };
        iface.natRole = r.value;
        return { output: '' };
      }
      if (ri.value === 'mtu') {
        const v = parseInt(orig[2], 10);
        if (!Number.isFinite(v)) return { output: '% Incomplete command.' };
        iface.mtu = String(v);
        return { output: '' };
      }
      return { output: invalidMsg(raw, orig[1] || orig[0], prompt) };
    }
    return { output: invalidMsg(raw, orig[0], prompt) };
  }

  // ---- RIP 서브모드 ----
  if (session.mode === 'rip') {
    if (cmd === 'network') {
      if (!orig[1]) return { output: '% Incomplete command.' };
      if (!isValidIP(orig[1])) return { output: invalidMsg(raw, orig[1], prompt) };
      if (!device.rip.networks.includes(orig[1])) device.rip.networks.push(orig[1]);
      return { output: '' };
    }
    if (cmd === 'version') { device.rip.version = parseInt(orig[1], 10) || 2; return { output: '' }; }
    if (cmd === 'auto-summary') { device.rip.autoSummary = true; return { output: '' }; }
    if (cmd === 'passive-interface') {
      const iface = orig[1] ? resolveInterface(device, orig[1]) : null;
      if (!iface) return { output: invalidMsg(raw, orig[1] || orig[0], prompt) };
      if (!Array.isArray(device.rip.passiveInterfaces)) device.rip.passiveInterfaces = [];
      if (!device.rip.passiveInterfaces.includes(iface.name)) device.rip.passiveInterfaces.push(iface.name);
      return { output: '' };
    }
    if (cmd === 'redistribute') {
      if (lower[1] === 'static') device.rip.redistributeStatic = true;
      return { output: '' };
    }
    if (cmd === 'default-information') { device.rip.defaultInformation = true; return { output: '' }; }
    if (cmd === 'timers') {
      const vals = orig.slice(2, 6).map(x => parseInt(x, 10));
      if (vals.length && vals.every(Number.isFinite)) device.rip.timers = vals;
      return { output: '' };
    }
    if (cmd === 'neighbor') {
      if (!isValidIP(orig[1] || '')) return { output: '% Incomplete command.' };
      if (!Array.isArray(device.rip.neighbors)) device.rip.neighbors = [];
      if (!device.rip.neighbors.some(n => n.ip === orig[1])) device.rip.neighbors.push({ ip: orig[1] });
      return { output: '' };
    }
    return { output: invalidMsg(raw, orig[0], prompt) };
  }

  // ---- OSPF 서브모드 ----
  if (session.mode === 'ospf') {
    if (cmd === 'network') {
      // network <ip> <wildcard> area <n>
      if (!orig[1] || !orig[2]) return { output: '% Incomplete command.' };
      if (!isValidIP(orig[1]) || !isValidIP(orig[2])) return { output: invalidMsg(raw, orig[1], prompt) };
      let area = 0;
      const ai = lower.indexOf('area');
      if (ai >= 0 && orig[ai + 1] !== undefined) area = parseInt(orig[ai + 1], 10) || 0;
      const exists = device.ospf.networks.some(n => n.network === orig[1] && n.wildcard === orig[2] && Number(n.area) === area);
      if (!exists) device.ospf.networks.push({ network: orig[1], wildcard: orig[2], area });
      return { output: '' };
    }
    if (cmd === 'router-id') {
      if (!orig[1] || !isValidIP(orig[1])) return { output: '% Incomplete command.' };
      device.ospf.routerId = orig[1];
      return { output: '' };
    }
    if (cmd === 'passive-interface') {
      const iface = orig[1] ? resolveInterface(device, orig[1]) : null;
      if (!iface) return { output: invalidMsg(raw, orig[1] || orig[0], prompt) };
      if (!Array.isArray(device.ospf.passiveInterfaces)) device.ospf.passiveInterfaces = [];
      if (!device.ospf.passiveInterfaces.includes(iface.name)) device.ospf.passiveInterfaces.push(iface.name);
      return { output: '' };
    }
    if (cmd === 'redistribute') { if (lower[1] === 'static') device.ospf.redistributeStatic = true; return { output: '' }; }
    if (cmd === 'default-information') { device.ospf.defaultInformation = true; return { output: '' }; }
    if (cmd === 'log-adjacency-changes') { device.ospf.logAdjacency = true; return { output: '' }; }
    if (cmd === 'auto-cost' || cmd === 'max-metric' || cmd === 'timers' || cmd === 'area') return { output: '' };
    if (cmd === 'cost') return { output: '' };
    return { output: invalidMsg(raw, orig[0], prompt) };
  }

  // ---- EIGRP 서브모드 ----
  if (session.mode === 'eigrp') {
    if (!device.eigrp) device.eigrp = { enabled: false, as: 100, networks: [], passiveInterfaces: [] };
    if (cmd === 'network') {
      if (!orig[1] || !orig[2]) return { output: '% Incomplete command.' };
      if (!isValidIP(orig[1]) || !isValidIP(orig[2])) return { output: invalidMsg(raw, orig[1], prompt) };
      if (!device.eigrp.networks.some(n => n.network === orig[1] && n.wildcard === orig[2])) {
        device.eigrp.networks.push({ network: orig[1], wildcard: orig[2] });
      }
      return { output: '' };
    }
    if (cmd === 'passive-interface') {
      const iface = orig[1] ? resolveInterface(device, orig[1]) : null;
      if (!iface) return { output: invalidMsg(raw, orig[1] || orig[0], prompt) };
      if (!Array.isArray(device.eigrp.passiveInterfaces)) device.eigrp.passiveInterfaces = [];
      if (!device.eigrp.passiveInterfaces.includes(iface.name)) device.eigrp.passiveInterfaces.push(iface.name);
      return { output: '' };
    }
    if (cmd === 'redistribute') { if (lower[1] === 'static') device.eigrp.redistributeStatic = true; return { output: '' }; }
    if (cmd === 'default-information') { device.eigrp.defaultInformation = true; return { output: '' }; }
    return { output: invalidMsg(raw, orig[0], prompt) };
  }

  // ---- BGP 서브모드 ----
  if (session.mode === 'bgp') {
    if (!device.bgp) device.bgp = { enabled: false, as: 65001, neighbors: [], networks: [] };
    if (cmd === 'neighbor') {
      if (!isValidIP(orig[1] || '')) return { output: '% Incomplete command.' };
      const raIdx = lower.indexOf('remote-as');
      const remoteAs = raIdx >= 0 ? parseInt(orig[raIdx + 1], 10) : NaN;
      if (!Number.isFinite(remoteAs)) return { output: '% Incomplete command.' };
      if (!Array.isArray(device.bgp.neighbors)) device.bgp.neighbors = [];
      const ex = device.bgp.neighbors.find(n => n.ip === orig[1]);
      if (ex) ex.remoteAs = remoteAs;
      else device.bgp.neighbors.push({ ip: orig[1], remoteAs });
      return { output: '' };
    }
    if (cmd === 'network') {
      if (!orig[1]) return { output: '% Incomplete command.' };
      if (!isValidIP(orig[1])) return { output: invalidMsg(raw, orig[1], prompt) };
      let mask = '';
      const mi = lower.indexOf('mask');
      if (mi >= 0) mask = orig[mi + 1] || '';
      if (!isValidIP(mask)) return { output: '% Incomplete command.' };
      if (!Array.isArray(device.bgp.networks)) device.bgp.networks = [];
      if (!device.bgp.networks.some(n => n.network === orig[1] && n.mask === mask)) {
        device.bgp.networks.push({ network: orig[1], mask });
      }
      return { output: '' };
    }
    if (cmd === 'router-id') {
      if (!isValidIP(orig[1] || '')) return { output: '% Incomplete command.' };
      device.bgp.routerId = orig[1];
      return { output: '' };
    }
    if (cmd === 'redistribute') { if (lower[1] === 'static') device.bgp.redistributeStatic = true; return { output: '' }; }
    return { output: invalidMsg(raw, orig[0], prompt) };
  }

  // ---- ACL 서브모드 (named) ----
  if (session.mode === 'acl-std' || session.mode === 'acl-ext') {
    const isExt = session.mode === 'acl-ext';
    const acl = findOrCreateAcl(device, { name: session.aclName || 'ACL', type: isExt ? 'extended' : 'standard' });
    if (cmd === 'permit' || cmd === 'deny') {
      const rule = parseAclRule(orig, isExt);
      if (!rule) return { output: invalidMsg(raw, orig[1] || orig[0], prompt) };
      acl.rules.push(rule);
      return { output: '' };
    }
    if (cmd === 'remark') {
      acl.rules.push({ action: 'remark', remark: orig.slice(1).join(' '), protocol: null, src: null, dst: null, dstPort: null, matches: 0 });
      return { output: '' };
    }
    return { output: invalidMsg(raw, orig[0], prompt) };
  }

  // ---- Line 서브모드 ----
  if (session.mode === 'line') {
    if (!device.lineVty) device.lineVty = { password: '', transport: '' };
    if (cmd === 'password') { device.lineVty.password = orig.slice(1).join(' '); return { output: '' }; }
    if (cmd === 'login') return { output: '' };
    if (cmd === 'transport') { device.lineVty.transport = orig.slice(2).join(' ') || orig[1] || ''; return { output: '' }; }
    if (cmd === 'exec-timeout') return { output: '' };
    if (cmd === 'logging' || cmd === 'synchronous') return { output: '' };
    return { output: invalidMsg(raw, orig[0], prompt) };
  }

  // ---- 전역 모드 ----
  if (session.mode === 'global') {
    if (cmd === 'ip') {
      if (!lower[1]) return { output: '% Incomplete command.' };
      const ipGlobalCands = ['access-list', 'classless', 'domain-lookup', 'host', 'nat', 'route'];
      const rig = resolveKeyword(lower[1], ipGlobalCands);
      if (rig.status === 'ambiguous') return { output: ambiguousMsg(orig[1]) };
      if (rig.status !== 'ok') return { output: invalidMsg(raw, orig[1], prompt) };
      if (rig.value === 'route') {
        const [net, mask, nh] = [orig[2], orig[3], orig[4]];
        if (!net || !mask || !nh) return { output: '% Incomplete command.' };
        if (!isValidIP(net) || !isValidMask(mask)) return { output: invalidMsg(raw, orig[2], prompt) };
        const ad = orig[5] ? (parseInt(orig[5], 10) || 1) : 1;
        if (isValidIP(nh)) {
          const existing = (device.staticRoutes || []).find(s => s.network === net && s.mask === mask && s.nextHop === nh && !s.ifaceName);
          if (existing) existing.ad = ad;
          else device.staticRoutes.push({ network: net, mask, nextHop: nh, ad });
          return { output: '' };
        }
        const iface = resolveInterface(device, nh);
        if (!iface) return { output: invalidMsg(raw, orig[4], prompt) };
        const existing = (device.staticRoutes || []).find(s => s.network === net && s.mask === mask && s.ifaceName === iface.name);
        if (existing) existing.ad = ad;
        else device.staticRoutes.push({ network: net, mask, nextHop: '', ifaceName: iface.name, ad });
        return { output: '' };
      }
      if (rig.value === 'domain-lookup') { device.domainLookup = true; return { output: '' }; }
      if (rig.value === 'classless') { device.classless = true; return { output: '' }; }
      if (rig.value === 'host') {
        if (!orig[2] || !isValidIP(orig[3] || '')) return { output: '% Incomplete command.' };
        if (!Array.isArray(device.ipHosts)) device.ipHosts = [];
        const ex = device.ipHosts.find(h => h.name.toLowerCase() === orig[2].toLowerCase());
        if (ex) ex.ip = orig[3];
        else device.ipHosts.push({ name: orig[2], ip: orig[3] });
        return { output: '' };
      }
      if (rig.value === 'access-list') {
        if (!lower[2] || !orig[3]) return { output: '% Incomplete command.' };
        const rt = resolveKeyword(lower[2], ['extended', 'standard']);
        if (rt.status !== 'ok') return { output: invalidMsg(raw, orig[2], prompt) };
        findOrCreateAcl(device, { name: orig[3], type: rt.value });
        session.mode = rt.value === 'standard' ? 'acl-std' : 'acl-ext';
        session.aclName = orig[3];
        return { output: '' };
      }
      if (rig.value === 'nat') {
        // ip nat inside source list <acl> interface <iface> overload | static <local> <global>
        if (lower[2] !== 'inside' || lower[3] !== 'source') return { output: invalidMsg(raw, orig[2] || orig[1], prompt) };
        if (!Array.isArray(device.natRules)) device.natRules = [];
        if (lower[4] === 'static') {
          if (!isValidIP(orig[5] || '') || !isValidIP(orig[6] || '')) return { output: '% Incomplete command.' };
          const ex = device.natRules.find(r => r.type === 'static' && r.local === orig[5]);
          if (ex) ex.global = orig[6];
          else device.natRules.push({ type: 'static', local: orig[5], global: orig[6] });
          return { output: '' };
        }
        if (lower[4] === 'list') {
          const listName = orig[5];
          const ifaceIdx = lower.indexOf('interface');
          const iface = ifaceIdx >= 0 ? resolveInterface(device, orig[ifaceIdx + 1]) : null;
          if (!listName || !iface) return { output: '% Incomplete command.' };
          if (!lower.includes('overload')) return { output: '% Incomplete command.' };
          const existing = device.natRules.find(r => r.type === 'overload' && String(r.list) === String(listName) && r.ifaceName === iface.name);
          if (!existing) device.natRules.push({ type: 'overload', list: listName, ifaceName: iface.name });
          return { output: '' };
        }
        return { output: invalidMsg(raw, orig[4] || orig[1], prompt) };
      }
      return { output: invalidMsg(raw, orig[1] || orig[0], prompt) };
    }
    if (cmd === 'router') {
      if (!lower[1]) return { output: '% Incomplete command.' };
      const rr = resolveKeyword(lower[1], ['bgp', 'eigrp', 'ospf', 'rip']);
      if (rr.status === 'ambiguous') return { output: ambiguousMsg(orig[1]) };
      if (rr.status !== 'ok') return { output: invalidMsg(raw, orig[1], prompt) };
      if (rr.value === 'rip') {
        device.rip.enabled = true;
        session.mode = 'rip'; session.proto = 'rip';
        return { output: '' };
      }
      if (rr.value === 'ospf') {
        const pid = parseInt(orig[2], 10) || 1;
        device.ospf.enabled = true; device.ospf.pid = pid;
        session.mode = 'ospf'; session.proto = 'ospf'; session.pid = pid;
        return { output: '' };
      }
      if (rr.value === 'eigrp') {
        const as = parseInt(orig[2], 10) || 100;
        if (!device.eigrp) device.eigrp = { enabled: false, as: 100, networks: [], passiveInterfaces: [] };
        device.eigrp.enabled = true; device.eigrp.as = as;
        session.mode = 'eigrp'; session.proto = 'eigrp'; session.pid = as;
        return { output: '' };
      }
      if (rr.value === 'bgp') {
        const as = parseInt(orig[2], 10) || 65001;
        if (!device.bgp) device.bgp = { enabled: false, as: 65001, neighbors: [], networks: [] };
        device.bgp.enabled = true; device.bgp.as = as;
        session.mode = 'bgp'; session.proto = 'bgp'; session.pid = as;
        return { output: '' };
      }
      return { output: invalidMsg(raw, orig[1], prompt) };
    }
    if (cmd === 'line') {
      if (lower[1] === 'vty' || lower[1] === 'console' || lower[1] === 'aux') {
        session.mode = 'line'; session.lineRange = orig.slice(1).join(' ');
        return { output: '' };
      }
      return { output: invalidMsg(raw, orig[1], prompt) };
    }
    if (cmd === 'access-list') {
      if (!orig[1]) return { output: '% Incomplete command.' };
      const num = parseInt(orig[1], 10);
      if (!Number.isFinite(num) || num < 1 || num > 199 || String(num) !== orig[1]) {
        return { output: invalidMsg(raw, orig[1], prompt) };
      }
      const type = num <= 99 ? 'standard' : 'extended';
      const rule = parseAclRule(orig.slice(2), type === 'extended');
      if (!rule) return { output: invalidMsg(raw, orig[2] || orig[1], prompt) };
      const acl = findOrCreateAcl(device, { name: String(num), id: num, type });
      acl.rules.push(rule);
      return { output: '' };
    }
    if (cmd === 'banner') {
      const rb = lower[1] ? resolveKeyword(lower[1], ['exec', 'login', 'motd']) : null;
      if (!lower[1] || rb?.status !== 'ok') return { output: invalidMsg(raw, orig[1] || orig[0], prompt) };
      let text = orig.slice(2).join(' ');
      if (text.length >= 2 && text[0] === text[text.length - 1] && !/[A-Za-z0-9]/.test(text[0])) {
        text = text.slice(1, -1);
      }
      if (rb.value === 'motd') device.bannerMotd = text;
      return { output: '' };
    }
    if (cmd === 'username') {
      if (!orig[1]) return { output: '% Incomplete command.' };
      if (!Array.isArray(device.usernames)) device.usernames = [];
      let privilege = 1;
      let password = '';
      const pi = lower.indexOf('privilege');
      if (pi >= 0) privilege = parseInt(orig[pi + 1], 10) || 1;
      const wi = lower.indexOf('password');
      if (wi >= 0) password = orig[wi + 1] || '';
      const existing = device.usernames.find(u => u.name === orig[1]);
      if (existing) { existing.privilege = privilege; existing.password = password; }
      else device.usernames.push({ name: orig[1], privilege, password });
      return { output: '' };
    }
    if (cmd === 'ntp') return handleNtpCommand(state, device, orig, lower, raw, prompt);
    if (cmd === 'service') return { output: '' };
    return { output: invalidMsg(raw, orig[0], prompt) };
  }

  // User/Priv 에서 처리되지 않은 명령
  return { output: invalidMsg(raw, orig[0], prompt) };
}

export { networkAddress, intToIP };
