// 라우팅 테이블 엔진 (L3 RIB 계산 + ACL 평가)
// - Connected/Local/Static/RIP/EIGRP/OSPF/BGP 후보 경로를 모아 prefix별 최적 경로(RIB) 산출
// - 패킷 추적(신호 전파)은 js/sim/core.js 가 이 모듈을 사용해 수행한다

import {
  ipToInt, isValidIP, isValidMask, maskToPrefix, networkAddress, sameSubnet, ipInWildcard, intToIP,
} from './ip.js';
import {
  getDevice, getInterface, getSwitchPort, linksOfDevice, linkOfInterface, neighborViaLink,
  endpointUp, linkStatus, ownerOfIP, primaryIP, resolveRouterInterface,
} from './topology.js';

function classfulNetwork(ip) {
  const p = ipToInt(ip);
  if (p === null) return null;
  const first = (p >>> 24) & 255;
  if (first < 128) return `${first}.0.0.0`;
  if (first < 192) return `${first}.${(p >>> 16) & 255}.0.0`;
  return `${first}.${(p >>> 16) & 255}.${(p >>> 8) & 255}.0`;
}

function makeRoute({ network, mask, type, ifaceName, nextHop = null, ad = 0, metric = 0, reachable = true }) {
  return {
    network, mask, prefixLen: maskToPrefix(mask),
    type, ifaceName: ifaceName || '', nextHop, ad, metric, reachable,
  };
}

// L3 디바이스(라우터/L3스위치)의 L3 인터페이스 목록: 라우터 실인터페이스 + L3 routed 포트/SVI
export function l3InterfaceList(device) {
  if (!device) return [];
  if (device.type === 'router') return device.interfaces || [];
  if (device.type === 'l3switch') {
    const routed = (device.ports || []).filter(p => p.routedPort).map(p => ({
      name: p.name, short: p.short, ip: p.ip || '', mask: p.mask || '', shutdown: p.shutdown, ospf: p.ospf || null, _routed: true,
    }));
    const svis = (device.svis || []).map(s => ({
      name: `Vlan${s.vlan}`, short: `Vlan${s.vlan}`, ip: s.ip || '', mask: s.mask || '', shutdown: s.shutdown, ospf: s.ospf || null, vlan: s.vlan, _svi: true,
    }));
    return [...routed, ...svis];
  }
  return [];
}

export function findL3Interface(device, nameOrToken) {
  if (!device || !nameOrToken) return null;
  const list = l3InterfaceList(device);
  if (device.type === 'router') {
    const r = resolveRouterInterface(device, nameOrToken);
    return r ? list.find(i => i.name === r.name) : null;
  }
  return list.find(i => i.name === nameOrToken || i.short === nameOrToken) || null;
}

export function passiveInterfaces(router, proto) {
  return router?.[proto]?.passiveInterfaces || [];
}

function hasStaticDefault(router) {
  return (router.staticRoutes || []).some(s => s.network === '0.0.0.0' && isValidIP(s.nextHop || ''));
}

// redistribute static / default-information originate 로 광고되는 서브넷
function redistributedSubnets(router, cfg) {
  const out = [];
  if (!cfg) return out;
  if (cfg.redistributeStatic) {
    for (const s of router.staticRoutes || []) {
      if (!isValidIP(s.network) || !isValidMask(s.mask)) continue;
      if (s.network === '0.0.0.0') continue; // 기본경로는 default-information으로만
      out.push({ network: s.network, mask: s.mask, ifaceName: '', redistributed: true });
    }
  }
  if (cfg.defaultInformation && hasStaticDefault(router)) {
    out.push({ network: '0.0.0.0', mask: '0.0.0.0', ifaceName: '', redistributed: true });
  }
  return out;
}

// RIP network 문이 활성화하는 인터페이스 서브넷 목록
export function ripAdvertisedSubnets(router) {
  const out = [];
  if (!router.rip?.enabled) return out;
  for (const iface of l3InterfaceList(router)) {
    if (iface.shutdown || !iface.ip) continue;
    const net = networkAddress(iface.ip, iface.mask);
    const classful = classfulNetwork(iface.ip);
    if (router.rip.networks.includes(net) || router.rip.networks.includes(classful)) {
      out.push({ network: net, mask: iface.mask, ifaceName: iface.name });
    }
  }
  return out.concat(redistributedSubnets(router, router.rip));
}

// 인터페이스가 OSPF에 포함되는가 → area 반환 또는 null
export function ospfAreaForInterface(router, iface) {
  if (!router.ospf?.enabled || iface.shutdown || !iface.ip) return null;
  // 인터페이스 단위 명령(ip ospf <pid> area <n>)이 네트워크 문보다 우선
  if (iface.ospf && iface.ospf.area !== undefined && iface.ospf.area !== null) return iface.ospf.area;
  for (const n of router.ospf.networks) {
    if (ipInWildcard(iface.ip, n.network, n.wildcard)) return n.area;
  }
  return null;
}

export function ospfAdvertisedSubnets(router) {
  const out = [];
  if (!router.ospf?.enabled) return out;
  for (const iface of l3InterfaceList(router)) {
    const area = ospfAreaForInterface(router, iface);
    if (area !== null) out.push({ network: networkAddress(iface.ip, iface.mask), mask: iface.mask, ifaceName: iface.name, area });
  }
  for (const s of redistributedSubnets(router, router.ospf)) out.push({ ...s, area: 0 });
  return out;
}

export function eigrpAdvertisedSubnets(router) {
  const out = [];
  if (!router.eigrp?.enabled) return out;
  for (const iface of l3InterfaceList(router)) {
    if (iface.shutdown || !iface.ip) continue;
    if ((router.eigrp.networks || []).some(n => ipInWildcard(iface.ip, n.network, n.wildcard))) {
      out.push({ network: networkAddress(iface.ip, iface.mask), mask: iface.mask, ifaceName: iface.name });
    }
  }
  return out.concat(redistributedSubnets(router, router.eigrp));
}

export function bgpAdvertisedSubnets(router) {
  const out = [];
  if (!router.bgp?.enabled) return out;
  for (const n of router.bgp.networks || []) {
    if (isValidIP(n.network) && isValidMask(n.mask)) out.push({ network: n.network, mask: n.mask, ifaceName: '' });
  }
  return out.concat(redistributedSubnets(router, router.bgp));
}

// 물리 링크 끝점의 L3 엔드포인트 정보 (라우터 실포트 / L3 routed 포트·SVI)
function l3EndpointFor(device, ifaceName) {
  if (device.type === 'router') {
    const i = getInterface(device, ifaceName);
    return i ? { ip: i.ip || '', mask: i.mask || '', name: i.name, shutdown: i.shutdown, rawName: i.name, ospfIface: i } : null;
  }
  if (device.type === 'l3switch') {
    const port = getSwitchPort(device, ifaceName);
    if (!port) return null;
    if (port.routedPort) {
      return { ip: port.ip || '', mask: port.mask || '', name: port.name, shutdown: port.shutdown, rawName: port.name, ospfIface: port };
    }
    const vlan = port.mode === 'trunk' ? Number(port.nativeVlan || 1) : Number(port.accessVlan || 1);
    const svi = (device.svis || []).find(s => s.vlan === vlan);
    return {
      ip: svi?.ip || '', mask: svi?.mask || '', name: `Vlan${vlan}`,
      shutdown: port.shutdown || (svi ? svi.shutdown : true), rawName: port.name,
      ospfIface: { ip: svi?.ip || '', mask: svi?.mask || '', shutdown: false, ospf: svi?.ospf || null },
    };
  }
  return null;
}

const isL3Node = (d) => !!d && (d.type === 'router' || d.type === 'l3switch');

// L3 노드 간 인접 관계 구축 (프로토콜별)
function routerAdjacency(state, protocol) {
  const adj = new Map(); // id -> [{neighborId, myIface, neighborIface, neighborIp, myIp}]
  const push = (from, e) => {
    if (!adj.has(from)) adj.set(from, []);
    adj.get(from).push(e);
  };
  const isPassive = (dev, proto, ep) => passiveInterfaces(dev, proto).some(p => p === ep.name || p === ep.rawName);
  for (const link of state.links) {
    const a = getDevice(state, link.a.deviceId);
    const b = getDevice(state, link.b.deviceId);
    if (!a || !b || !isL3Node(a) || !isL3Node(b)) continue;
    const ia = l3EndpointFor(a, link.a.ifaceName);
    const ib = l3EndpointFor(b, link.b.ifaceName);
    if (!ia || !ib || ia.shutdown || ib.shutdown || !ia.ip || !ib.ip) continue;
    if (!sameSubnet(ia.ip, ia.mask, ib.ip)) continue;

    if (protocol === 'rip') {
      if (isPassive(a, 'rip', ia) || isPassive(b, 'rip', ib)) continue;
      const advA = ripAdvertisedSubnets(a).some(s => s.ifaceName === ia.name);
      const advB = ripAdvertisedSubnets(b).some(s => s.ifaceName === ib.name);
      if (!advA || !advB) continue;
    } else if (protocol === 'eigrp') {
      if (!a.eigrp?.enabled || !b.eigrp?.enabled) continue;
      if (Number(a.eigrp.as) !== Number(b.eigrp.as)) continue;
      if (isPassive(a, 'eigrp', ia) || isPassive(b, 'eigrp', ib)) continue;
      const advA = eigrpAdvertisedSubnets(a).some(s => s.ifaceName === ia.name);
      const advB = eigrpAdvertisedSubnets(b).some(s => s.ifaceName === ib.name);
      if (!advA || !advB) continue;
    } else {
      // ospf
      if (isPassive(a, 'ospf', ia) || isPassive(b, 'ospf', ib)) continue;
      const areaA = ospfAreaForInterface(a, ia.ospfIface);
      const areaB = ospfAreaForInterface(b, ib.ospfIface);
      if (areaA === null || areaB === null || Number(areaA) !== Number(areaB)) continue;
    }
    push(a.id, { neighborId: b.id, myIface: ia.name, neighborIface: ib.name, neighborIp: ib.ip, myIp: ia.ip });
    push(b.id, { neighborId: a.id, myIface: ib.name, neighborIface: ia.name, neighborIp: ia.ip, myIp: ib.ip });
  }
  return adj;
}

// BGP 피어 인접: 링크 양쪽이 서로를 neighbor로 설정하고 remote-as가 일치할 때만 성립
export function bgpAdjacency(state) {
  const adj = new Map();
  const push = (from, e) => {
    if (!adj.has(from)) adj.set(from, []);
    adj.get(from).push(e);
  };
  for (const link of state.links) {
    const a = getDevice(state, link.a.deviceId);
    const b = getDevice(state, link.b.deviceId);
    if (!a || !b || !isL3Node(a) || !isL3Node(b)) continue;
    if (!a.bgp?.enabled || !b.bgp?.enabled) continue;
    const ia = l3EndpointFor(a, link.a.ifaceName);
    const ib = l3EndpointFor(b, link.b.ifaceName);
    if (!ia || !ib || ia.shutdown || ib.shutdown || !ia.ip || !ib.ip) continue;
    if (!sameSubnet(ia.ip, ia.mask, ib.ip)) continue;
    const peerAB = (a.bgp.neighbors || []).some(n => n.ip === ib.ip && Number(n.remoteAs) === Number(b.bgp.as));
    const peerBA = (b.bgp.neighbors || []).some(n => n.ip === ia.ip && Number(n.remoteAs) === Number(a.bgp.as));
    if (!peerAB || !peerBA) continue;
    push(a.id, { neighborId: b.id, myIface: ia.name, neighborIface: ib.name, neighborIp: ib.ip, myIp: ia.ip });
    push(b.id, { neighborId: a.id, myIface: ib.name, neighborIface: ia.name, neighborIp: ia.ip, myIp: ib.ip });
  }
  return adj;
}

// 인터페이스에 케이블로 연결된 상대의 IP (ip route ... <interface> 형태용)
export function neighborIpViaIface(state, router, ifaceName) {
  const link = linkOfInterface(state, router.id, ifaceName);
  if (!link) return null;
  const { device: neigh, ifaceName: nIface } = neighborViaLink(state, link, router.id);
  if (!neigh) return null;
  if (neigh.type === 'router') return getInterface(neigh, nIface)?.ip || null;
  if (neigh.type === 'l3switch') {
    const p = getSwitchPort(neigh, nIface);
    if (p?.routedPort) return p.ip || null;
    const vlan = p?.mode === 'trunk' ? Number(p.nativeVlan || 1) : Number(p.accessVlan || 1);
    return (neigh.svis || []).find(s => s.vlan === vlan)?.ip || null;
  }
  if (neigh.type === 'switch') return null; // 스위치 뒤는 목적 IP 그대로 L2 전달
  return neigh.net?.ip || null;
}

// 소스 라우터 기준으로 BFS 수행 → {routerId: {dist, firstHopNeighborId, firstHopMyIface, firstHopNeighborIp}}
function bfsFrom(adj, srcId) {
  const dist = new Map([[srcId, 0]]);
  const firstHop = new Map();
  const queue = [srcId];
  while (queue.length) {
    const cur = queue.shift();
    const d = dist.get(cur);
    for (const e of (adj.get(cur) || [])) {
      if (dist.has(e.neighborId)) continue;
      dist.set(e.neighborId, d + 1);
      if (cur === srcId) {
        firstHop.set(e.neighborId, { neighborId: e.neighborId, myIface: e.myIface, neighborIp: e.neighborIp });
      } else {
        firstHop.set(e.neighborId, firstHop.get(cur));
      }
      queue.push(e.neighborId);
    }
  }
  return { dist, firstHop };
}

function outgoingIfaceForNextHop(router, nextHop) {
  // nextHop을 포함하는 인터페이스 (up 우선)
  const sorted = [...l3InterfaceList(router)].sort((a, b) => (a.shutdown === b.shutdown ? 0 : a.shutdown ? 1 : -1));
  for (const iface of sorted) {
    if (iface.ip && sameSubnet(iface.ip, iface.mask, nextHop)) {
      return { iface, reachable: !iface.shutdown };
    }
  }
  return { iface: null, reachable: false };
}

export function computeRoutingTable(state, router) {
  const candidates = [];

  // Connected + Local
  for (const iface of l3InterfaceList(router)) {
    if (iface.shutdown || !iface.ip || !isValidMask(iface.mask)) continue;
    candidates.push(makeRoute({
      network: networkAddress(iface.ip, iface.mask), mask: iface.mask,
      type: 'C', ifaceName: iface.name, ad: 0, metric: 0,
    }));
    candidates.push(makeRoute({
      network: iface.ip, mask: '255.255.255.255',
      type: 'L', ifaceName: iface.name, ad: 0, metric: 0,
    }));
  }

  // Static (넥스트홉 IP 형태 + 인터페이스 지정 형태)
  for (const s of router.staticRoutes || []) {
    if (!isValidIP(s.network) || !isValidMask(s.mask)) continue;
    if (s.ifaceName) {
      const iface = findL3Interface(router, s.ifaceName);
      if (!iface) continue;
      const nextHop = isValidIP(s.nextHop) ? s.nextHop : neighborIpViaIface(state, router, iface.name);
      candidates.push(makeRoute({
        network: s.network, mask: s.mask, type: 'S',
        ifaceName: iface.name, nextHop,
        ad: s.ad || 1, metric: 0, reachable: !iface.shutdown,
      }));
      continue;
    }
    if (!isValidIP(s.nextHop)) continue;
    const { iface, reachable } = outgoingIfaceForNextHop(router, s.nextHop);
    candidates.push(makeRoute({
      network: s.network, mask: s.mask, type: 'S',
      ifaceName: iface ? iface.name : '', nextHop: s.nextHop,
      ad: s.ad || 1, metric: 0, reachable,
    }));
  }

  // RIP
  if (router.rip?.enabled) {
    const adj = routerAdjacency(state, 'rip');
    const { dist, firstHop } = bfsFrom(adj, router.id);
    for (const [rid, d] of dist) {
      if (rid === router.id || d === 0) continue;
      const target = getDevice(state, rid);
      const fh = firstHop.get(rid);
      if (!fh) continue;
      for (const sub of ripAdvertisedSubnets(target)) {
        candidates.push(makeRoute({
          network: sub.network, mask: sub.mask, type: 'R',
          ifaceName: fh.myIface, nextHop: fh.neighborIp, ad: 120, metric: d,
        }));
      }
    }
  }

  // OSPF
  if (router.ospf?.enabled) {
    const adj = routerAdjacency(state, 'ospf');
    const { dist, firstHop } = bfsFrom(adj, router.id);
    for (const [rid, d] of dist) {
      if (rid === router.id || d === 0) continue;
      const target = getDevice(state, rid);
      const fh = firstHop.get(rid);
      if (!fh) continue;
      for (const sub of ospfAdvertisedSubnets(target)) {
        candidates.push(makeRoute({
          network: sub.network, mask: sub.mask, type: 'O',
          ifaceName: fh.myIface, nextHop: fh.neighborIp, ad: 110, metric: d,
        }));
      }
    }
  }

  // EIGRP (AD 90)
  if (router.eigrp?.enabled) {
    const adj = routerAdjacency(state, 'eigrp');
    const { dist, firstHop } = bfsFrom(adj, router.id);
    for (const [rid, d] of dist) {
      if (rid === router.id || d === 0) continue;
      const target = getDevice(state, rid);
      const fh = firstHop.get(rid);
      if (!fh) continue;
      for (const sub of eigrpAdvertisedSubnets(target)) {
        candidates.push(makeRoute({
          network: sub.network, mask: sub.mask, type: 'D',
          ifaceName: fh.myIface, nextHop: fh.neighborIp, ad: 90, metric: 28160 * d,
        }));
      }
    }
  }

  // BGP (eBGP AD 20 / iBGP AD 200, metric = AS path 길이 ≒ 홉 수)
  if (router.bgp?.enabled) {
    const adj = bgpAdjacency(state);
    const { dist, firstHop } = bfsFrom(adj, router.id);
    for (const [rid, d] of dist) {
      if (rid === router.id || d === 0) continue;
      const target = getDevice(state, rid);
      const fh = firstHop.get(rid);
      if (!fh) continue;
      const firstHopDev = getDevice(state, fh.neighborId);
      const ad = Number(firstHopDev?.bgp?.as) !== Number(router.bgp.as) ? 20 : 200;
      for (const sub of bgpAdvertisedSubnets(target)) {
        candidates.push(makeRoute({
          network: sub.network, mask: sub.mask, type: 'B',
          ifaceName: fh.myIface, nextHop: fh.neighborIp, ad, metric: d,
        }));
      }
    }
  }

  // RIB에는 prefix당 최적 경로 1개만 설치 (AD → metric 순)
  const best = new Map();
  for (const r of candidates) {
    const key = `${r.network}/${r.prefixLen}`;
    const cur = best.get(key);
    if (!cur || r.ad < cur.ad || (r.ad === cur.ad && r.metric < cur.metric)) best.set(key, r);
  }
  return [...best.values()];
}

export function lookupRoute(state, router, dstIP) {
  if (!router || (router.type !== 'router' && router.type !== 'l3switch') || !isValidIP(dstIP)) return null;
  const table = computeRoutingTable(state, router);
  const matches = table.filter(r => {
    const netInt = ipToInt(r.network); const maskInt = ipToInt(r.mask); const dst = ipToInt(dstIP);
    return netInt !== null && (((dst & maskInt) >>> 0) === netInt);
  });
  matches.sort((a, b) => (b.prefixLen - a.prefixLen) || (a.ad - b.ad) || (a.metric - b.metric));
  return matches[0] || null;
}

// ---------------- ACL 평가 ----------------
// ACL 규칙 형태: {action:'permit'|'deny', protocol:'icmp'|'tcp'|'udp'|'ip'|null(standard),
//   src:{kind:'any'|'host'|'network', ip?, network?, wildcard?}, dst:{...}|null,
//   dstPort:{start,end}|null, matches:number}
export function findAcl(device, nameOrId) {
  if (!device || nameOrId === undefined || nameOrId === null || nameOrId === '') return null;
  const key = String(nameOrId);
  return (device.acls || []).find(a => String(a.name) === key || String(a.id) === key) || null;
}

function aclEndpointMatches(spec, ip) {
  if (!spec || !ip) return true;
  if (spec.kind === 'any') return true;
  if (spec.kind === 'host') return ip === spec.ip;
  if (spec.kind === 'network') return ipInWildcard(ip, spec.network, spec.wildcard);
  return true;
}

// 반환: ACL이 없으면 null, 있으면 {action:'permit'|'deny', rule|null, acl, implicit:boolean}
export function evaluateAcl(device, nameOrId, pkt) {
  const acl = findAcl(device, nameOrId);
  if (!acl) return null;
  const proto = String(pkt.protocol || 'icmp').toLowerCase();
  for (const rule of acl.rules || []) {
    if (rule.action !== 'permit' && rule.action !== 'deny') continue;
    if (rule.protocol && rule.protocol !== 'ip' && rule.protocol !== proto) continue;
    if (rule.dstPort) {
      if (proto !== 'tcp' && proto !== 'udp') continue;
      const port = pkt.dstPort ?? 0;
      if (port < rule.dstPort.start || port > rule.dstPort.end) continue;
    }
    if (!aclEndpointMatches(rule.src, pkt.srcIP)) continue;
    if (rule.dst && !aclEndpointMatches(rule.dst, pkt.dstIP)) continue;
    rule.matches = (rule.matches || 0) + 1;
    return { action: rule.action, rule, acl, implicit: false };
  }
  return { action: 'deny', rule: null, acl, implicit: true };
}

// NAT ACL 판정 헬퍼: src 가 ACL에 permit 되는가 (이름/번호, 없으면 false)
export function aclPermitsSource(device, nameOrId, srcIP) {
  const acl = findAcl(device, nameOrId);
  if (!acl) return false;
  const res = evaluateAcl(device, nameOrId, { srcIP, dstIP: '0.0.0.0', protocol: 'icmp' });
  return res?.action === 'permit';
}

export { intToIP };
