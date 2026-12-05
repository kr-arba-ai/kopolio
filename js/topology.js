// 토폴로지 상태 / 디바이스 팩토리 / 예제 랩
// 이 모듈은 DOM에 의존하지 않아 Node 테스트에서도 그대로 사용 가능

import { isValidIP, isValidMask } from './ip.js';

let uidCounter = 1;
export function uid(prefix = 'id') {
  return `${prefix}${Date.now().toString(36)}${(uidCounter++).toString(36)}${Math.floor(Math.random() * 1e4).toString(36)}`;
}

function nextMac() {
  const h = () => Math.floor(Math.random() * 256).toString(16).padStart(2, '0').toUpperCase();
  return `00:${h()}:${h()}:${h()}:${h()}:${h()}`;
}

export const ROUTER_IFACE_DEFS = [
  { name: 'GigabitEthernet0/0', short: 'Gi0/0', typePrefix: 'gi' },
  { name: 'GigabitEthernet0/1', short: 'Gi0/1', typePrefix: 'gi' },
  { name: 'GigabitEthernet1/0', short: 'Gi1/0', typePrefix: 'gi' },
];

export function makeRouterInterfaces() {
  return ROUTER_IFACE_DEFS.map((d, i) => ({
    name: d.name,
    short: d.short,
    typePrefix: d.typePrefix,
    ip: '',
    mask: '',
    shutdown: true,
    description: '',
    bandwidth: 1000000, // kbps (Gi 표시용)
    duplex: '',          // full | half | auto (미설정 시 '')
    speed: '',           // 10 | 100 | 1000 (미설정 시 '')
    mtu: '',             // 미설정 시 기본 1500
    ospf: null,          // 인터페이스 단위 OSPF: {pid, area}
    aclIn: '',           // inbound access-group
    aclOut: '',          // outbound access-group
    natRole: '',         // 'inside' | 'outside' | ''
    linkId: null,
  }));
}

export function makeSwitchPorts() {
  const ports = [];
  for (let i = 1; i <= 24; i++) {
    ports.push({
      name: `FastEthernet0/${i}`, short: `Fa0/${i}`, typePrefix: 'fa', num: i,
      mode: 'access',            // access | trunk | dynamic
      accessVlan: 1,
      nativeVlan: 1,
      allowedVlans: 'all',       // 'all' | number[]
      shutdown: false,
      description: '',
      duplex: '', speed: '', mtu: '',
      routedPort: false,         // L3: no switchport routed 포트
      ip: '', mask: '',
      ospf: null,                // routed 포트 OSPF {pid, area}
      aclIn: '', aclOut: '', natRole: '',
      helperAddress: '',         // routed 포트 DHCP 릴레이
      portfast: false,
      channelGroup: 0, lacpMode: '',   // LACP EtherChannel: channel-group <n> mode active|passive|on
      stpCost: null, stpPriority: null,
      portSecurity: null,        // {enabled, maximum, violation, macs:[]}
      linkId: null,
    });
  }
  for (let i = 1; i <= 2; i++) {
    ports.push({
      name: `GigabitEthernet0/${i}`, short: `Gi0/${i}`, typePrefix: 'gi', num: i,
      mode: 'access', accessVlan: 1, nativeVlan: 1, allowedVlans: 'all',
      shutdown: false, description: '', duplex: '', speed: '', mtu: '',
      routedPort: false, ip: '', mask: '', ospf: null, aclIn: '', aclOut: '', natRole: '', helperAddress: '',
      portfast: false, channelGroup: 0, lacpMode: '', stpCost: null, stpPriority: null, portSecurity: null, linkId: null,
    });
  }
  return ports;
}

export function getSwitchPort(device, ifaceName) {
  if (!device || (device.type !== 'switch' && device.type !== 'l3switch') || !ifaceName) return null;
  if (!Array.isArray(device.ports)) return null;
  return device.ports.find(p => p.name === ifaceName) || null;
}

export function resolveSwitchPort(device, token) {
  if (!device || (device.type !== 'switch' && device.type !== 'l3switch') || !token || !Array.isArray(device.ports)) return null;
  const t = String(token).toLowerCase();
  return device.ports.find(p => {
    const aliases = [p.name.toLowerCase(), p.short.toLowerCase(), `${p.typePrefix[0]}0/${p.num}`, `${p.typePrefix}0/${p.num}`];
    return aliases.includes(t);
  }) || null;
}

export function createDevice(state, type, x, y) {
  const counters = state.counters || (state.counters = { pc: 0, router: 0, switch: 0, server: 0, l3switch: 0 });
  if (counters.l3switch === undefined) counters.l3switch = 0;
  const base = { id: uid('dev-'), type, x, y, mac: nextMac(), linkIds: [], arpCache: {} };

  if (type === 'router') {
    counters.router++;
    const n = counters.router;
    return {
      ...base,
      label: `Router${n - 1}`,
      hostname: `R${n}`,
      model: 'KR-1000',
      interfaces: makeRouterInterfaces(),
      staticRoutes: [],
      rip: { enabled: false, version: 2, networks: [], autoSummary: true, passiveInterfaces: [], redistributeStatic: false, defaultInformation: false, timers: null },
      ospf: { enabled: false, pid: 1, routerId: '', networks: [], passiveInterfaces: [], redistributeStatic: false, defaultInformation: false, logAdjacency: false },
      eigrp: { enabled: false, as: 100, networks: [], passiveInterfaces: [], redistributeStatic: false, defaultInformation: false },
      bgp: { enabled: false, as: 65001, neighbors: [], networks: [], redistributeStatic: false },
      acls: [],          // [{name, type:'standard'|'extended', id, rules:[...]}]
      ipHosts: [],       // [{name, ip}]
      natRules: [],      // [{type:'overload', list, ifaceName} | {type:'static', local, global}]
      domainLookup: true,
      classless: true,
      enableSecret: '',
      bannerMotd: '',
      debug: [],         // 디버그 플래그들 (예: 'ip packet')
      startup: null, // write memory 로 저장된 설정 스냅샷
    };
  }
  if (type === 'switch') {
    counters.switch++;
    const n = counters.switch;
    return {
      ...base,
      label: `Switch${n - 1}`,
      hostname: `S${n}`,
      model: 'KS-3000',
      ports: makeSwitchPorts(),
      vlans: [{ id: 1, name: 'default', state: 'active' }],
      spanningTree: { enabled: true, mode: 'pvst', priority: 32768, priorities: {} },
      macTable: {},      // L2 학습 테이블: {"<vlan>:<mac>": portIfaceName} (레거시 "<mac>" 키도 조회)
      macStatic: [],     // [{mac, vlan, portName}]
      sviVlan: 1,
      sviShutdown: true,
      net: { ip: '', mask: '', gateway: '' },
      switchPortsUsed: 0,
    };
  }
  if (type === 'l3switch') {
    counters.l3switch++;
    const n = counters.l3switch;
    return {
      ...base,
      label: `L3Switch${n - 1}`,
      hostname: `LS${n}`,
      model: 'KS-9000',
      ports: makeSwitchPorts(),
      vlans: [{ id: 1, name: 'default', state: 'active' }],
      svis: [{ vlan: 1, ip: '', mask: '', shutdown: true, ospf: null, aclIn: '', aclOut: '', natRole: '', helperAddress: '' }],
      spanningTree: { enabled: true, mode: 'pvst', priority: 32768, priorities: {} },
      macTable: {},
      macStatic: [],
      sviVlan: 1,
      sviShutdown: true,
      ipRouting: true,
      net: { ip: '', mask: '', gateway: '' },
      staticRoutes: [],
      rip: { enabled: false, version: 2, networks: [], autoSummary: true, passiveInterfaces: [], redistributeStatic: false, defaultInformation: false, timers: null },
      ospf: { enabled: false, pid: 1, routerId: '', networks: [], passiveInterfaces: [], redistributeStatic: false, defaultInformation: false, logAdjacency: false },
      eigrp: { enabled: false, as: 100, networks: [], passiveInterfaces: [], redistributeStatic: false, defaultInformation: false },
      bgp: { enabled: false, as: 65001, neighbors: [], networks: [], redistributeStatic: false },
      acls: [],
      ipHosts: [],
      natRules: [],
      domainLookup: true,
      classless: true,
      enableSecret: '',
      bannerMotd: '',
      debug: [],
      lineVty: null,
      startup: null,
    };
  }
  if (type === 'server') {
    counters.server++;
    const n = counters.server;
    return {
      ...base,
      label: `Server${n - 1}`,
      hostname: `Server${n}`,
      model: 'KS-100',
      net: { ip: `192.168.1.${100 + n}`, mask: '255.255.255.0', gateway: '192.168.1.1', dhcp: false },
      dhcpConfig: { enabled: true, poolStart: '192.168.1.100', poolEnd: '192.168.1.199', mask: '255.255.255.0', gateway: '192.168.1.1', dnsServer: `192.168.1.${100 + n}`, ntpServer: `192.168.1.${100 + n}` },
      dnsRecords: {},   // {name: ip}
      dnsEnabled: true,
      web: { enabled: true, port: 80 },
      webPages: {
        '/': { title: 'Kopolio Web Server', body: '<h1>Welcome to Kopolio Web Server</h1><p>This page is served by your virtual server (KS-100).</p><p><a href="/about.html">About this server</a> · <a href="/services.html">Services</a></p>' },
        '/about.html': { title: 'About this server', body: '<h1>About KS-100</h1><p>Kopolio virtual server running Web, DHCP, DNS and NTP services.</p><p><a href="/">Home</a></p>' },
        '/services.html': { title: 'Services', body: '<h1>Services</h1><ul><li>HTTP — port 80</li><li>DHCP — port 67</li><li>DNS — port 53</li><li>NTP — port 123</li></ul><p><a href="/">Home</a></p>' },
      },
      ntp: { enabled: true, stratum: 2 },
    };
  }
  // pc (기본값)
  counters.pc++;
  const n = counters.pc;
  return {
    ...base,
    type: 'pc',
    label: `PC${n - 1}`,
    hostname: `PC${n}`,
    model: 'KP-100',
    net: { ip: '', mask: '', gateway: '', dhcp: false, dnsServer: '', ntpServer: '', dhcpServer: '' },
  };
}

export function createEmptyState() {
  return {
    version: 1,
    name: 'Untitled',
    counters: { pc: 0, router: 0, switch: 0, server: 0, l3switch: 0 },
    devices: [],
    links: [],
    texts: [],
  };
}

// 텍스트 노트(주석) 추가 — 토폴로지에 테스트 항목/설명 적기용
export function addTextNote(state, x, y, text) {
  if (!Array.isArray(state.texts)) state.texts = [];
  const note = { id: uid('text-'), x, y, text };
  state.texts.push(note);
  return note;
}

export function getTextNote(state, id) {
  return (state.texts || []).find(t => t.id === id) || null;
}

export function getDevice(state, id) {
  return state.devices.find(d => d.id === id) || null;
}

export function getInterface(device, ifaceName) {
  if (!device || device.type !== 'router') return null;
  return device.interfaces.find(i => i.name === ifaceName) || null;
}

// 인터페이스명 해석: GigabitEthernet0/0, gi0/0, g0/0, fa0/0 등 약어 허용
export function resolveRouterInterface(device, token) {
  if (!device || device.type !== 'router' || !token) return null;
  const t = String(token).toLowerCase().replace(/-/g, '');
  return device.interfaces.find(i => {
    const nums = i.name.replace(/^.*?(\d+\/\d+)$/, '$1');
    const aliases = [i.name.toLowerCase().replace(/-/g, ''), i.short.toLowerCase(), `${i.typePrefix}${nums}`, `${i.typePrefix[0]}${nums}`];
    return aliases.includes(t);
  }) || null;
}

// 링크를 통해 연결된 상대 디바이스/인터페이스 찾기 (라우터 인터페이스 관점)
export function neighborViaLink(state, link, fromDeviceId) {
  const isA = link.a.deviceId === fromDeviceId;
  const ep = isA ? link.b : link.a;
  return { device: getDevice(state, ep.deviceId), ifaceName: ep.ifaceName, endpoint: ep };
}

export function linkOfInterface(state, deviceId, ifaceName) {
  const dev = getDevice(state, deviceId);
  if (!dev) return null;
  if (dev.type === 'router') {
    const iface = getInterface(dev, ifaceName);
    if (!iface || !iface.linkId) return null;
    return state.links.find(l => l.id === iface.linkId) || null;
  }
  // PC/Switch/Server: device.linkIds 로 찾고 ifaceName 매칭
  return state.links.find(l =>
    (l.a.deviceId === deviceId && l.a.ifaceName === ifaceName) ||
    (l.b.deviceId === deviceId && l.b.ifaceName === ifaceName)) || null;
}

export function linksOfDevice(state, deviceId) {
  return state.links.filter(l => l.a.deviceId === deviceId || l.b.deviceId === deviceId);
}

// 엔드포인트가 "up" 상태인지: 라우터/스위치 포트는 shutdown이 아닌 포트, 그 외 항상 up
export function endpointUp(state, deviceId, ifaceName) {
  const dev = getDevice(state, deviceId);
  if (!dev) return false;
  if (dev.type === 'router') {
    const iface = getInterface(dev, ifaceName);
    return !!iface && !iface.shutdown;
  }
  if (dev.type === 'switch' || dev.type === 'l3switch') {
    const port = getSwitchPort(dev, ifaceName);
    return port ? !port.shutdown : true;
  }
  return true;
}

export function linkStatus(state, link) {
  const aUp = endpointUp(state, link.a.deviceId, link.a.ifaceName);
  const bUp = endpointUp(state, link.b.deviceId, link.b.ifaceName);
  if (aUp && bUp) return { up: true, reason: 'up' };
  return { up: false, reason: !aUp ? 'local-shutdown' : 'remote-shutdown' };
}

export function addLink(state, epA, epB, cable = 'straight') {
  const link = { id: uid('link-'), a: epA, b: epB, cable };
  state.links.push(link);
  for (const ep of [epA, epB]) {
    const dev = getDevice(state, ep.deviceId);
    if (!dev) continue;
    if (dev.type === 'router') {
      const iface = getInterface(dev, ep.ifaceName);
      if (iface) iface.linkId = link.id;
    }
    if (dev.type === 'switch' || dev.type === 'l3switch') {
      const port = getSwitchPort(dev, ep.ifaceName) || resolveSwitchPort(dev, ep.ifaceName);
      if (port) port.linkId = link.id;
    }
    if (!dev.linkIds) dev.linkIds = [];
    if (!dev.linkIds.includes(link.id)) dev.linkIds.push(link.id);
  }
  return link;
}

export function removeLink(state, linkId) {
  const link = state.links.find(l => l.id === linkId);
  if (!link) return;
  for (const ep of [link.a, link.b]) {
    const dev = getDevice(state, ep.deviceId);
    if (!dev) continue;
    if (dev.type === 'router') {
      const iface = getInterface(dev, ep.ifaceName);
      if (iface) iface.linkId = null;
    }
    if (dev.type === 'switch' || dev.type === 'l3switch') {
      const port = getSwitchPort(dev, ep.ifaceName) || resolveSwitchPort(dev, ep.ifaceName);
      if (port) port.linkId = null;
    }
    dev.linkIds = (dev.linkIds || []).filter(id => id !== linkId);
  }
  state.links = state.links.filter(l => l.id !== linkId);
}

export function removeDevice(state, deviceId) {
  for (const l of linksOfDevice(state, deviceId)) removeLink(state, l.id);
  state.devices = state.devices.filter(d => d.id !== deviceId);
}

// 디바이스의 대표 IP (PC ip / 라우터 첫 up 인터페이스 IP / L3 routed·SVI IP)
export function primaryIP(device) {
  if (!device) return '';
  if (device.type === 'router') {
    const iface = device.interfaces.find(i => !i.shutdown && i.ip) || device.interfaces.find(i => i.ip);
    return iface ? iface.ip : '';
  }
  if (device.type === 'l3switch') {
    const routed = (device.ports || []).find(p => p.routedPort && !p.shutdown && p.ip);
    if (routed) return routed.ip;
    const svi = (device.svis || []).find(s => !s.shutdown && s.ip);
    if (svi) return svi.ip;
    const sviAny = (device.svis || []).find(s => s.ip);
    if (sviAny) return sviAny.ip;
    return device.net?.ip || '';
  }
  return device.net?.ip || '';
}

// IP를 소유한 디바이스 찾기 (PC/Server IP, 라우터 인터페이스 IP)
export function ownerOfIP(state, ip) {
  if (!ip || !isValidIP(ip)) return null;
  for (const d of state.devices) {
    if (d.type === 'router') {
      const iface = d.interfaces.find(i => i.ip === ip);
      if (iface) return { device: d, ifaceName: iface.name };
    } else if (d.type === 'l3switch') {
      const port = (d.ports || []).find(p => p.routedPort && p.ip === ip);
      if (port) return { device: d, ifaceName: port.name };
      const svi = (d.svis || []).find(s => s.ip === ip);
      if (svi) return { device: d, ifaceName: `Vlan${svi.vlan}` };
      if (d.net && d.net.ip === ip) return { device: d, ifaceName: ifaceNameForEndpoint(state, d) };
    } else if (d.net && d.net.ip === ip) {
      return { device: d, ifaceName: ifaceNameForEndpoint(state, d) };
    }
  }
  return null;
}

export function ifaceNameForEndpoint(state, device) {
  // PC/서버는 Fa0, 스위치(L2/L3)는 링크에서 찾은 포트명 (없으면 Fa0)
  if (device.type !== 'switch' && device.type !== 'l3switch') return 'FastEthernet0';
  const l = linksOfDevice(state, device.id)[0];
  if (!l) return 'FastEthernet0/1';
  return l.a.deviceId === device.id ? l.a.ifaceName : l.b.ifaceName;
}

export function freeInterfaceFor(state, device) {
  if (device.type === 'router') {
    const iface = device.interfaces.find(i => !i.linkId);
    return iface ? iface.name : null;
  }
  if (device.type === 'switch' || device.type === 'l3switch') {
    const used = new Set(
      linksOfDevice(state, device.id).map(l => (l.a.deviceId === device.id ? l.a.ifaceName : l.b.ifaceName))
    );
    const port = (device.ports || []).find(p => !used.has(p.name));
    return port ? port.name : null;
  }
  // PC / Server: 포트 1개
  if (linksOfDevice(state, device.id).length === 0) return 'FastEthernet0';
  return null;
}

export function freeInterfacesFor(state, device) {
  if (device.type === 'router') return device.interfaces.filter(i => !i.linkId).map(i => i.name);
  if (device.type === 'switch' || device.type === 'l3switch') {
    const used = new Set(
      linksOfDevice(state, device.id).map(l => (l.a.deviceId === device.id ? l.a.ifaceName : l.b.ifaceName))
    );
    return (device.ports || []).filter(p => !used.has(p.name)).map(p => p.name);
  }
  const one = freeInterfaceFor(state, device);
  return one ? [one] : [];
}

// 디바이스의 전체 포트/인터페이스 목록 (포트 지정 선택용)
export function allInterfacesFor(device) {
  if (!device) return [];
  if (device.type === 'router') return (device.interfaces || []).map(i => i.name);
  if (device.type === 'switch' || device.type === 'l3switch') return (device.ports || []).map(p => p.name);
  return ['FastEthernet0']; // PC / Server
}

// 같은 디바이스 쌍 사이의 병렬 링크(LACP 번들 포함) 순차 오프셋(px, 수직 방향)
// 링크 생성 순서대로 중심에서 대칭으로 벌린다: 1개→[0], 2개→[-8,8], 3개→[-16,0,16]...
export function parallelLinkOffset(state, link) {
  if (!link || !state) return 0;
  const pairKey = (l) => [l.a.deviceId, l.b.deviceId].sort().join('|');
  const key = pairKey(link);
  const group = state.links.filter(l => pairKey(l) === key);
  if (group.length < 2) return 0;
  const idx = group.findIndex(l => l.id === link.id);
  if (idx < 0) return 0;
  return (idx - (group.length - 1) / 2) * 16;
}

// 프로그램밍적 설정 헬퍼 (랩 생성용)
export function configureInterface(device, shortOrName, ip, mask, up = true) {
  const iface = device.interfaces.find(i =>
    i.name === shortOrName || i.short === shortOrName ||
    i.name.toLowerCase().replace(/-/g, '') === String(shortOrName).toLowerCase().replace(/-/g, ''));
  if (!iface) return;
  iface.ip = ip;
  iface.mask = mask;
  iface.shutdown = !up;
}

export function setPcNet(device, ip, mask, gateway) {
  device.net = { ip, mask, gateway, dhcp: false };
}

function buildTwoRouterLab(mode) {
  const state = createEmptyState();
  state.name = `Two Router ${mode.toUpperCase()} Lab`;

  const pc0 = createDevice(state, 'pc', 130, 200);
  const sw0 = createDevice(state, 'switch', 300, 200);
  const r1 = createDevice(state, 'router', 480, 200);
  const r2 = createDevice(state, 'router', 730, 200);
  const sw1 = createDevice(state, 'switch', 910, 200);
  const pc1 = createDevice(state, 'pc', 1080, 200);
  state.devices.push(pc0, sw0, r1, r2, sw1, pc1);

  // 케이블: PC-Switch, Switch-R1, R1-R2(cross), R2-Switch, Switch-PC
  addLink(state, { deviceId: pc0.id, ifaceName: 'FastEthernet0' }, { deviceId: sw0.id, ifaceName: 'FastEthernet0/1' }, 'straight');
  addLink(state, { deviceId: sw0.id, ifaceName: 'FastEthernet0/2' }, { deviceId: r1.id, ifaceName: 'GigabitEthernet0/0' }, 'straight');
  addLink(state, { deviceId: r1.id, ifaceName: 'GigabitEthernet0/1' }, { deviceId: r2.id, ifaceName: 'GigabitEthernet0/1' }, 'cross');
  addLink(state, { deviceId: r2.id, ifaceName: 'GigabitEthernet0/0' }, { deviceId: sw1.id, ifaceName: 'FastEthernet0/1' }, 'straight');
  addLink(state, { deviceId: sw1.id, ifaceName: 'FastEthernet0/2' }, { deviceId: pc1.id, ifaceName: 'FastEthernet0' }, 'straight');

  setPcNet(pc0, '192.168.1.10', '255.255.255.0', '192.168.1.1');
  setPcNet(pc1, '192.168.2.10', '255.255.255.0', '192.168.2.1');

  configureInterface(r1, 'Gi0/0', '192.168.1.1', '255.255.255.0', true);
  configureInterface(r1, 'Gi0/1', '10.0.0.1', '255.255.255.0', true);
  configureInterface(r2, 'Gi0/1', '10.0.0.2', '255.255.255.0', true);
  configureInterface(r2, 'Gi0/0', '192.168.2.1', '255.255.255.0', true);

  if (mode === 'static') {
    r1.staticRoutes.push({ network: '192.168.2.0', mask: '255.255.255.0', nextHop: '10.0.0.2', ad: 1 });
    r2.staticRoutes.push({ network: '192.168.1.0', mask: '255.255.255.0', nextHop: '10.0.0.1', ad: 1 });
  } else if (mode === 'rip') {
    Object.assign(r1.rip, { enabled: true, version: 2, networks: ['192.168.1.0', '10.0.0.0'], autoSummary: true });
    Object.assign(r2.rip, { enabled: true, version: 2, networks: ['192.168.2.0', '10.0.0.0'], autoSummary: true });
  } else if (mode === 'ospf') {
    Object.assign(r1.ospf, { enabled: true, pid: 1, routerId: '1.1.1.1', networks: [{ network: '192.168.1.0', wildcard: '0.0.0.255', area: 0 }, { network: '10.0.0.0', wildcard: '0.0.0.255', area: 0 }] });
    Object.assign(r2.ospf, { enabled: true, pid: 1, routerId: '2.2.2.2', networks: [{ network: '192.168.2.0', wildcard: '0.0.0.255', area: 0 }, { network: '10.0.0.0', wildcard: '0.0.0.255', area: 0 }] });
  } else if (mode === 'eigrp') {
    Object.assign(r1.eigrp, { enabled: true, as: 100, networks: [{ network: '192.168.1.0', wildcard: '0.0.0.255' }, { network: '10.0.0.0', wildcard: '0.0.0.255' }] });
    Object.assign(r2.eigrp, { enabled: true, as: 100, networks: [{ network: '192.168.2.0', wildcard: '0.0.0.255' }, { network: '10.0.0.0', wildcard: '0.0.0.255' }] });
  } else if (mode === 'bgp') {
    Object.assign(r1.bgp, { enabled: true, as: 65001, neighbors: [{ ip: '10.0.0.2', remoteAs: 65002 }], networks: [{ network: '192.168.1.0', mask: '255.255.255.0' }] });
    Object.assign(r2.bgp, { enabled: true, as: 65002, neighbors: [{ ip: '10.0.0.1', remoteAs: 65001 }], networks: [{ network: '192.168.2.0', mask: '255.255.255.0' }] });
  } else if (mode === 'nat') {
    // PAT(overload) 랩: R1 Gi0/1 은 공인망(203.0.113.0/30)
    configureInterface(r1, 'Gi0/1', '203.0.113.1', '255.255.255.252', true);
    configureInterface(r2, 'Gi0/1', '203.0.113.2', '255.255.255.252', true);
    const r1In = getInterface(r1, 'GigabitEthernet0/0');
    const r1Out = getInterface(r1, 'GigabitEthernet0/1');
    if (r1In) r1In.natRole = 'inside';
    if (r1Out) r1Out.natRole = 'outside';
    r1.acls.push({ name: '1', type: 'standard', id: 1, rules: [{ action: 'permit', protocol: null, src: { kind: 'network', network: '192.168.1.0', wildcard: '0.0.0.255' }, dst: null, dstPort: null, matches: 0 }] });
    r1.natRules.push({ type: 'overload', list: '1', ifaceName: 'GigabitEthernet0/1' });
    r1.staticRoutes.push({ network: '192.168.2.0', mask: '255.255.255.0', nextHop: '203.0.113.2', ad: 1 });
    r2.staticRoutes.push({ network: '192.168.1.0', mask: '255.255.255.0', nextHop: '203.0.113.1', ad: 1 });
  } else if (mode === 'acl') {
    r1.staticRoutes.push({ network: '192.168.2.0', mask: '255.255.255.0', nextHop: '10.0.0.2', ad: 1 });
    r2.staticRoutes.push({ network: '192.168.1.0', mask: '255.255.255.0', nextHop: '10.0.0.1', ad: 1 });
    r1.acls.push({
      name: '100', type: 'extended', id: 100,
      rules: [
        { action: 'deny', protocol: 'icmp', src: { kind: 'any' }, dst: { kind: 'any' }, dstPort: null, matches: 0 },
        { action: 'permit', protocol: 'ip', src: { kind: 'any' }, dst: { kind: 'any' }, dstPort: null, matches: 0 },
      ],
    });
    const r1Out = getInterface(r1, 'GigabitEthernet0/1');
    if (r1Out) r1Out.aclOut = '100';
  }
  const modeDesc = { static: 'Static Routing (ip route)', rip: 'RIP Dynamic Routing', ospf: 'OSPF Dynamic Routing', eigrp: 'EIGRP Dynamic Routing', bgp: 'BGP Route Advertisement', nat: 'PAT NAT (overload)', acl: 'ACL Filtering' }[mode] || mode;
  addTextNote(state, 605, 62, `Goal: PC0 ↔ PC1 communication\nMode: ${modeDesc}\nCheck: Double-click PC0 → Command Prompt → ping 192.168.2.10\nDouble-click a router → show ip route`);
  addTextNote(state, 605, 352, 'Note: The first ping shows .!!!! (80%) because of ARP\n!!!!! from the second ping on');
  if (mode === 'acl') {
    addTextNote(state, 880, 62, 'ACL Test\n1) PC0 → PC1 ping: must fail\n   (R1 Gi0/1 ACL 100 deny icmp)\n2) R1 CLI: interface gi0/1\n   → no ip access-group 100 out\n3) Ping again: must succeed');
  }
  if (mode === 'nat') {
    addTextNote(state, 880, 62, 'PAT NAT Test\nAfter PC0 → PC1 ping\nR1 CLI: show ip nat translations');
  }
  return state;
}

export function buildStaticLab() { return buildTwoRouterLab('static'); }
export function buildRipLab() { return buildTwoRouterLab('rip'); }
export function buildOspfLab() { return buildTwoRouterLab('ospf'); }
export function buildVlanLab() {
  const state = createEmptyState();
  state.name = 'VLAN / Trunk Lab';
  const pc0 = createDevice(state, 'pc', 150, 150);
  const pc2 = createDevice(state, 'pc', 150, 320);
  const sw1 = createDevice(state, 'switch', 360, 235);
  const sw2 = createDevice(state, 'switch', 640, 235);
  const pc1 = createDevice(state, 'pc', 850, 150);
  const pc3 = createDevice(state, 'pc', 850, 320);
  state.devices.push(pc0, pc2, sw1, sw2, pc1, pc3);

  addLink(state, { deviceId: pc0.id, ifaceName: 'FastEthernet0' }, { deviceId: sw1.id, ifaceName: 'FastEthernet0/1' }, 'straight');
  addLink(state, { deviceId: pc2.id, ifaceName: 'FastEthernet0' }, { deviceId: sw1.id, ifaceName: 'FastEthernet0/2' }, 'straight');
  addLink(state, { deviceId: sw1.id, ifaceName: 'GigabitEthernet0/1' }, { deviceId: sw2.id, ifaceName: 'GigabitEthernet0/1' }, 'cross');
  addLink(state, { deviceId: pc1.id, ifaceName: 'FastEthernet0' }, { deviceId: sw2.id, ifaceName: 'FastEthernet0/1' }, 'straight');
  addLink(state, { deviceId: pc3.id, ifaceName: 'FastEthernet0' }, { deviceId: sw2.id, ifaceName: 'FastEthernet0/2' }, 'straight');

  for (const sw of [sw1, sw2]) {
    sw.vlans = [{ id: 1, name: 'default', state: 'active' }, { id: 10, name: 'DATA', state: 'active' }, { id: 20, name: 'VOICE', state: 'active' }];
    const fa1 = getSwitchPort(sw, 'FastEthernet0/1');
    const fa2 = getSwitchPort(sw, 'FastEthernet0/2');
    const gi1 = getSwitchPort(sw, 'GigabitEthernet0/1');
    if (fa1) fa1.accessVlan = 10;
    if (fa2) fa2.accessVlan = 20;
    if (gi1) { gi1.mode = 'trunk'; gi1.allowedVlans = [10, 20]; }
  }
  setPcNet(pc0, '192.168.10.10', '255.255.255.0', '');
  setPcNet(pc1, '192.168.10.11', '255.255.255.0', '');
  setPcNet(pc2, '192.168.20.10', '255.255.255.0', '');
  setPcNet(pc3, '192.168.20.11', '255.255.255.0', '');
  addTextNote(state, 500, 66, 'VLAN Test (Trunk Gi0/1)\nVLAN10: PC0 ↔ PC1 ping succeeds\nVLAN20: PC2 ↔ PC3 ping succeeds\nPackets between different VLANs fail (no SVI)\nSwitch CLI: show vlan brief / show mac-address-table');
  return state;
}

export function buildEigrpLab() { return buildTwoRouterLab('eigrp'); }
export function buildBgpLab() { return buildTwoRouterLab('bgp'); }
export function buildNatLab() { return buildTwoRouterLab('nat'); }

export function buildL3Lab() {
  const state = createEmptyState();
  state.name = 'L3 Switch Lab';
  const pc0 = createDevice(state, 'pc', 130, 150);
  const pc1 = createDevice(state, 'pc', 130, 330);
  const l3 = createDevice(state, 'l3switch', 370, 240);
  const r = createDevice(state, 'router', 620, 240);
  const pc2 = createDevice(state, 'pc', 850, 240);
  state.devices.push(pc0, pc1, l3, r, pc2);

  addLink(state, { deviceId: pc0.id, ifaceName: 'FastEthernet0' }, { deviceId: l3.id, ifaceName: 'FastEthernet0/1' }, 'straight');
  addLink(state, { deviceId: pc1.id, ifaceName: 'FastEthernet0' }, { deviceId: l3.id, ifaceName: 'FastEthernet0/2' }, 'straight');
  addLink(state, { deviceId: l3.id, ifaceName: 'GigabitEthernet0/1' }, { deviceId: r.id, ifaceName: 'GigabitEthernet0/1' }, 'cross');
  addLink(state, { deviceId: r.id, ifaceName: 'GigabitEthernet0/0' }, { deviceId: pc2.id, ifaceName: 'FastEthernet0' }, 'straight');

  l3.vlans = [{ id: 1, name: 'default', state: 'active' }, { id: 10, name: 'DATA', state: 'active' }, { id: 20, name: 'VOICE', state: 'active' }];
  const fa1 = getSwitchPort(l3, 'FastEthernet0/1');
  const fa2 = getSwitchPort(l3, 'FastEthernet0/2');
  if (fa1) fa1.accessVlan = 10;
  if (fa2) fa2.accessVlan = 20;
  l3.svis = [
    { vlan: 1, ip: '', mask: '', shutdown: true, ospf: null, aclIn: '', aclOut: '', natRole: '', helperAddress: '' },
    { vlan: 10, ip: '192.168.10.1', mask: '255.255.255.0', shutdown: false, ospf: null, aclIn: '', aclOut: '', natRole: '', helperAddress: '' },
    { vlan: 20, ip: '192.168.20.1', mask: '255.255.255.0', shutdown: false, ospf: null, aclIn: '', aclOut: '', natRole: '', helperAddress: '' },
  ];
  const gi1 = getSwitchPort(l3, 'GigabitEthernet0/1');
  if (gi1) { gi1.routedPort = true; gi1.ip = '10.0.0.1'; gi1.mask = '255.255.255.252'; gi1.shutdown = false; }
  l3.staticRoutes.push({ network: '192.168.30.0', mask: '255.255.255.0', nextHop: '10.0.0.2', ad: 1 });

  configureInterface(r, 'GigabitEthernet0/1', '10.0.0.2', '255.255.255.252', true);
  configureInterface(r, 'GigabitEthernet0/0', '192.168.30.1', '255.255.255.0', true);
  r.staticRoutes.push({ network: '192.168.10.0', mask: '255.255.255.0', nextHop: '10.0.0.1', ad: 1 });
  r.staticRoutes.push({ network: '192.168.20.0', mask: '255.255.255.0', nextHop: '10.0.0.1', ad: 1 });

  setPcNet(pc0, '192.168.10.10', '255.255.255.0', '192.168.10.1');
  setPcNet(pc1, '192.168.20.10', '255.255.255.0', '192.168.20.1');
  setPcNet(pc2, '192.168.30.10', '255.255.255.0', '192.168.30.1');
  addTextNote(state, 370, 58, 'L3 Inter-VLAN Test\nPC0(VLAN10) ↔ PC1(VLAN20) ping succeeds\nSVI Vlan10/20 act as the gateways');
  addTextNote(state, 620, 358, 'Remote Network Test\nPC0 → PC2(192.168.30.10) ping succeeds\nPath: L3 routed Gi0/1 → Router → PC2\nL3 CLI: show ip route / show ip interface brief');
  return state;
}

export function buildDhcpRelayLab() {
  const state = createEmptyState();
  state.name = 'DHCP Relay Lab';
  const pc0 = createDevice(state, 'pc', 130, 240);
  const l3 = createDevice(state, 'l3switch', 370, 240);
  const server = createDevice(state, 'server', 620, 140);
  const pc1 = createDevice(state, 'pc', 620, 340);
  state.devices.push(pc0, l3, server, pc1);

  addLink(state, { deviceId: pc0.id, ifaceName: 'FastEthernet0' }, { deviceId: l3.id, ifaceName: 'FastEthernet0/1' }, 'straight');
  addLink(state, { deviceId: l3.id, ifaceName: 'FastEthernet0/2' }, { deviceId: pc1.id, ifaceName: 'FastEthernet0' }, 'straight');
  addLink(state, { deviceId: l3.id, ifaceName: 'FastEthernet0/3' }, { deviceId: server.id, ifaceName: 'FastEthernet0' }, 'straight');

  l3.vlans = [{ id: 1, name: 'default', state: 'active' }, { id: 10, name: 'CLIENTS', state: 'active' }, { id: 20, name: 'SERVERS', state: 'active' }];
  const fa1 = getSwitchPort(l3, 'FastEthernet0/1');
  const fa2 = getSwitchPort(l3, 'FastEthernet0/2');
  const fa3 = getSwitchPort(l3, 'FastEthernet0/3');
  if (fa1) fa1.accessVlan = 10;
  if (fa2) fa2.accessVlan = 20;
  if (fa3) fa3.accessVlan = 20;
  l3.svis = [
    { vlan: 1, ip: '', mask: '', shutdown: true, ospf: null, aclIn: '', aclOut: '', natRole: '', helperAddress: '' },
    { vlan: 10, ip: '192.168.10.1', mask: '255.255.255.0', shutdown: false, ospf: null, aclIn: '', aclOut: '', natRole: '', helperAddress: '192.168.20.100' },
    { vlan: 20, ip: '192.168.20.1', mask: '255.255.255.0', shutdown: false, ospf: null, aclIn: '', aclOut: '', natRole: '', helperAddress: '' },
  ];
  setPcNet(pc0, '', '', '');
  setPcNet(pc1, '192.168.20.10', '255.255.255.0', '192.168.20.1');
  server.net = { ip: '192.168.20.100', mask: '255.255.255.0', gateway: '192.168.20.1', dhcp: false };
  server.dhcpConfig = { enabled: true, poolStart: '192.168.10.50', poolEnd: '192.168.10.60', mask: '255.255.255.0', gateway: '192.168.10.1' };
  addTextNote(state, 370, 66, 'DHCP Relay Test\n1) Double-click PC0 → IP Configuration → DHCP\n   or Command Prompt → ipconfig /renew\n2) L3 SVI Vlan10 helper → 192.168.20.100\nExpected: lease 192.168.10.50 (first packet shows ARP .)');
  return state;
}

export function buildAclLab() { return buildTwoRouterLab('acl'); }

export function buildStpLab() {
  const state = buildVlanLab();
  state.name = 'STP Redundant Lab';
  const sw1 = state.devices.find(d => d.label === 'Switch0');
  const sw2 = state.devices.find(d => d.label === 'Switch1');
  addLink(state, { deviceId: sw1.id, ifaceName: 'GigabitEthernet0/2' }, { deviceId: sw2.id, ifaceName: 'GigabitEthernet0/2' }, 'straight');
  for (const sw of [sw1, sw2]) {
    const p = getSwitchPort(sw, 'GigabitEthernet0/2');
    if (p) { p.mode = 'trunk'; p.allowedVlans = [10, 20]; }
  }
  const existing = (state.texts || [])[0];
  const stpText = 'STP Redundancy Test\nDual trunk links Gi0/1 and Gi0/2\nSwitch CLI: show spanning-tree → check 1 blocking port (orange link)\nPC0 ↔ PC1 (VLAN10) ping must succeed';
  if (existing) { existing.x = 500; existing.y = 62; existing.text = stpText; }
  else addTextNote(state, 500, 62, stpText);
  return state;
}

export function buildRstpLab() {
  const state = buildStpLab();
  state.name = 'RSTP Rapid-PVST Lab';
  const switches = state.devices.filter(d => d.type === 'switch' || d.type === 'l3switch');
  for (const sw of switches) {
    if (!sw.spanningTree) sw.spanningTree = { enabled: true, mode: 'rstp', priority: 32768, priorities: {} };
    sw.spanningTree.mode = 'rstp';
  }
  // Switch0를 루트 브리지로 고정 (priority 4096)
  const sw0 = state.devices.find(d => d.label === 'Switch0');
  if (sw0) sw0.spanningTree.priority = 4096;
  // PC 연결 포트는 RSTP edge port (portfast) — 즉시 forwarding
  for (const sw of switches) {
    for (const pn of ['FastEthernet0/1', 'FastEthernet0/2']) {
      const p = getSwitchPort(sw, pn);
      if (p) p.portfast = true;
    }
  }
  const existing = (state.texts || [])[0];
  const rstpText = 'RSTP (Rapid-PVST) Test\nDual trunk links Gi0/1 and Gi0/2\nSwitch0 = root bridge (priority 4096)\nSwitch CLI: show spanning-tree mode rstp\n→ 1 discarding port (orange link, was "blocking")\nEdge ports (portfast): PC links forward immediately\nPC0 ↔ PC1 (VLAN10) ping must succeed';
  if (existing) { existing.x = 500; existing.y = 62; existing.text = rstpText; }
  else addTextNote(state, 500, 62, rstpText);
  return state;
}

export function buildEmptyLab() {
  const state = createEmptyState();
  state.name = 'Untitled';
  const pc = createDevice(state, 'pc', 200, 220);
  const sw = createDevice(state, 'switch', 400, 220);
  const r = createDevice(state, 'router', 620, 220);
  state.devices.push(pc, sw, r);
  addLink(state, { deviceId: pc.id, ifaceName: 'FastEthernet0' }, { deviceId: sw.id, ifaceName: 'FastEthernet0/1' }, 'straight');
  addLink(state, { deviceId: sw.id, ifaceName: 'FastEthernet0/2' }, { deviceId: r.id, ifaceName: 'GigabitEthernet0/0' }, 'straight');
  return state;
}

// 직렬화 (런타임 필드 _ 제외)
export function serializeState(state) {
  return JSON.stringify(state, (k, v) => (k.startsWith('_') ? undefined : v), 2);
}

export function validateState(obj) {
  if (!obj || !Array.isArray(obj.devices) || !Array.isArray(obj.links)) return null;
  const s = createEmptyState();
  Object.assign(s, obj);
  s.counters = { pc: 0, router: 0, switch: 0, server: 0, l3switch: 0, ...(obj.counters || {}) };
  s.texts = Array.isArray(s.texts)
    ? s.texts.filter(t => t && typeof t.text === 'string').map(t => ({ id: t.id || uid('text-'), x: Number(t.x) || 0, y: Number(t.y) || 0, text: t.text }))
    : [];
  s.devices.forEach(d => {
    if (!d.linkIds) d.linkIds = [];
    if (!d.arpCache) d.arpCache = {};
    if (d.type === 'router' && !Array.isArray(d.interfaces)) d.interfaces = makeRouterInterfaces();
    if (d.type === 'router' || d.type === 'l3switch') {
      if (!d.staticRoutes) d.staticRoutes = [];
      if (!d.rip) d.rip = { enabled: false, version: 2, networks: [], autoSummary: true };
      if (!d.ospf) d.ospf = { enabled: false, pid: 1, routerId: '', networks: [] };
      if (!d.eigrp) d.eigrp = { enabled: false, as: 100, networks: [], passiveInterfaces: [], redistributeStatic: false, defaultInformation: false };
      if (!d.bgp) d.bgp = { enabled: false, as: 65001, neighbors: [], networks: [], redistributeStatic: false };
      for (const proto of ['rip', 'ospf', 'eigrp']) {
        if (!Array.isArray(d[proto].passiveInterfaces)) d[proto].passiveInterfaces = [];
        if (d[proto].redistributeStatic === undefined) d[proto].redistributeStatic = false;
        if (d[proto].defaultInformation === undefined) d[proto].defaultInformation = false;
      }
      if (!Array.isArray(d.acls)) d.acls = [];
      if (!Array.isArray(d.ipHosts)) d.ipHosts = [];
      if (!Array.isArray(d.natRules)) d.natRules = [];
      if (!Array.isArray(d.debug)) d.debug = [];
      if (d.domainLookup === undefined) d.domainLookup = true;
      if (d.classless === undefined) d.classless = true;
      if (!d.enableSecret) d.enableSecret = '';
      if (!d.bannerMotd) d.bannerMotd = '';
      for (const iface of d.interfaces || []) {
        if (iface.duplex === undefined) iface.duplex = '';
        if (iface.speed === undefined) iface.speed = '';
        if (iface.mtu === undefined) iface.mtu = '';
        if (iface.ospf === undefined) iface.ospf = null;
        if (iface.aclIn === undefined) iface.aclIn = '';
        if (iface.aclOut === undefined) iface.aclOut = '';
        if (iface.natRole === undefined) iface.natRole = '';
      }
    }
    if ((d.type === 'pc' || d.type === 'server' || d.type === 'switch' || d.type === 'l3switch') && !d.net) {
      d.net = { ip: '', mask: '', gateway: '' };
    }
    if (d.net && d.net.dhcp === undefined) d.net.dhcp = false;
    if (d.type === 'switch' || d.type === 'l3switch') {
      if (!d.macTable) d.macTable = {};
      if (!Array.isArray(d.ports)) d.ports = makeSwitchPorts();
      else {
        const defaults = new Map(makeSwitchPorts().map(p => [p.name, p]));
        for (const p of d.ports) {
          const def = defaults.get(p.name);
          if (!def) continue;
          for (const k of Object.keys(def)) if (p[k] === undefined) p[k] = def[k];
        }
      }
      if (!Array.isArray(d.vlans) || !d.vlans.length) d.vlans = [{ id: 1, name: 'default', state: 'active' }];
      if (!d.vlans.some(v => v.id === 1)) d.vlans.unshift({ id: 1, name: 'default', state: 'active' });
      if (!d.spanningTree) d.spanningTree = { enabled: true, mode: 'pvst', priority: 32768, priorities: {} };
      if (!Array.isArray(d.macStatic)) d.macStatic = [];
      if (d.sviVlan === undefined) d.sviVlan = 1;
      if (d.sviShutdown === undefined) d.sviShutdown = true;
      if (d.type === 'l3switch') {
        if (!Array.isArray(d.svis)) d.svis = [{ vlan: 1, ip: '', mask: '', shutdown: true, ospf: null, aclIn: '', aclOut: '', natRole: '', helperAddress: '' }];
        for (const svi of d.svis) {
          if (svi.ip === undefined) svi.ip = '';
          if (svi.mask === undefined) svi.mask = '';
          if (svi.shutdown === undefined) svi.shutdown = true;
          if (svi.ospf === undefined) svi.ospf = null;
          if (svi.aclIn === undefined) svi.aclIn = '';
          if (svi.aclOut === undefined) svi.aclOut = '';
          if (svi.natRole === undefined) svi.natRole = '';
          if (svi.helperAddress === undefined) svi.helperAddress = '';
        }
        if (d.ipRouting === undefined) d.ipRouting = true;
      }
      // 링크 동기화: ports.linkId를 실제 링크 기준으로 재구성
      for (const p of d.ports) p.linkId = null;
      for (const l of s.links || []) {
        for (const ep of [l.a, l.b]) {
          if (ep.deviceId === d.id) {
            const port = d.ports.find(p => p.name === ep.ifaceName);
            if (port) port.linkId = l.id;
          }
        }
      }
    }
    if (d.type === 'server') {
      if (!d.dhcpConfig) d.dhcpConfig = { enabled: true, poolStart: '192.168.1.100', poolEnd: '192.168.1.199', mask: d.net?.mask || '255.255.255.0', gateway: d.net?.gateway || '', dnsServer: d.net?.ip || '', ntpServer: d.net?.ip || '' };
      if (!d.dnsRecords) d.dnsRecords = {};
      if (d.dnsEnabled === undefined) d.dnsEnabled = true;
      if (!d.web) d.web = { enabled: true, port: 80 };
      if (!d.webPages || typeof d.webPages !== 'object') {
        d.webPages = {
          '/': { title: 'Kopolio Web Server', body: '<h1>Welcome to Kopolio Web Server</h1><p>This page is served by your virtual server (KS-100).</p><p><a href="/about.html">About this server</a> · <a href="/services.html">Services</a></p>' },
          '/about.html': { title: 'About this server', body: '<h1>About KS-100</h1><p>Kopolio virtual server running Web, DHCP, DNS and NTP services.</p><p><a href="/">Home</a></p>' },
          '/services.html': { title: 'Services', body: '<h1>Services</h1><ul><li>HTTP — port 80</li><li>DHCP — port 67</li><li>DNS — port 53</li><li>NTP — port 123</li></ul><p><a href="/">Home</a></p>' },
        };
      }
      if (!d.ntp) d.ntp = { enabled: true, stratum: 2 };
    }
    if ((d.type === 'pc' || d.type === 'server') && d.net) {
      if (d.net.dnsServer === undefined) d.net.dnsServer = '';
      if (d.net.ntpServer === undefined) d.net.ntpServer = '';
      if (d.net.dhcpServer === undefined) d.net.dhcpServer = '';
    }
  });
  // 잘못된 IP가 있으면 버리지 않고 그대로 두되 검증은 엔진에서
  return s;
}
