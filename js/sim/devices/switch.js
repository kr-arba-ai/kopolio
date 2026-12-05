// Switch 디바이스 핸들러 — L2 상세: VLAN/Trunk, MAC 학습, STP, Port-Security
import { sameSubnet, isValidMask } from '../../ip.js';
import {
  getDevice, getSwitchPort, linksOfDevice, linkOfInterface, neighborViaLink, ownerOfIP,
} from '../../topology.js';

const normMac = (mac) => mac ? String(mac).toUpperCase() : mac;
const macKey = (vlan, mac) => `${vlan ?? 1}:${normMac(mac)}`;

export function parseMacKey(key) {
  const parts = String(key).split(':');
  if (parts.length >= 7) return { vlan: Number(parts[0]) || 1, mac: parts.slice(1).join(':') };
  return { vlan: 1, mac: String(key).toUpperCase() };
}

export function learnMac(device, mac, portName, vlan = 1) {
  if (!device || !mac || !portName) return;
  if (!device.macTable) device.macTable = {};
  device.macTable[macKey(vlan, mac)] = portName;
}

// 정적 MAC 엔트리 우선, 그다음 동적 학습 테이블 (레거시 "<mac>" 키도 조회)
export function lookupMac(device, mac, vlan = 1) {
  if (!device || !mac) return null;
  const target = normMac(mac);
  const stat = (device.macStatic || []).find(e => normMac(e.mac) === target && Number(e.vlan) === Number(vlan ?? 1));
  if (stat) return stat.portName;
  const table = device.macTable || {};
  if (table[macKey(vlan, target)]) return table[macKey(vlan, target)];
  if (table[target]) return table[target];
  return null;
}

export function countMacsOnPort(device, portName) {
  let n = 0;
  for (const [key, port] of Object.entries(device.macTable || {})) {
    if (port !== portName) continue;
    void key;
    n++;
  }
  for (const e of device.macStatic || []) if (e.portName === portName) n++;
  return n;
}

// Port-Security를 검사하며 학습한다. 위반 시 false 반환 (shutdown 정책이면 포트를 내린다)
export function learnMacChecked(device, mac, portName, vlan = 1) {
  if (!device || !mac || !portName) return true;
  const port = getSwitchPort(device, portName);
  const sec = port?.portSecurity;
  if (sec?.enabled) {
    const target = normMac(mac);
    const alreadyHere = lookupMac(device, target, vlan) === portName;
    const staticAllowed = (sec.macs || []).some(m => normMac(m) === target);
    if (!alreadyHere && !staticAllowed && countMacsOnPort(device, portName) >= (sec.maximum || 2)) {
      if (sec.violation === 'shutdown') port.shutdown = true;
      return false;
    }
  }
  learnMac(device, mac, portName, vlan);
  return true;
}

export function portAllowsVlan(port, vlan) {
  if (!port) return true;
  const v = Number(vlan ?? 1);
  if (port.mode === 'trunk') {
    return port.allowedVlans === 'all' || !Array.isArray(port.allowedVlans) || port.allowedVlans.includes(v);
  }
  return Number(port.accessVlan ?? 1) === v;
}

export function ingressVlanForPort(port, taggedVlan) {
  if (!port) return taggedVlan ?? 1;
  if (port.mode === 'trunk') return taggedVlan ?? Number(port.nativeVlan ?? 1);
  return Number(port.accessVlan ?? 1);
}

function myIfaceName(link, deviceId) {
  return (link.a.deviceId === deviceId ? link.a : link.b).ifaceName;
}

function portCostOf(port) {
  if (port?.stpCost) return Number(port.stpCost);
  return port?.typePrefix === 'gi' ? 4 : 19;
}

// 목적 IP 소유자까지 VLAN을 허용하는 포트만 거쳐 첫 홉 찾기 (Unknown-MAC flooding의 도달 포트)
export function floodFirstHop(state, switchId, targetIp, vlan) {
  const owner = ownerOfIP(state, targetIp);
  if (!owner) return null;
  const targetId = owner.device.id;
  const visited = new Set([switchId]);
  const queue = [switchId];
  const firstLink = new Map();
  while (queue.length) {
    const cur = queue.shift();
    const curDev = getDevice(state, cur);
    for (const link of linksOfDevice(state, cur)) {
      const myPort = getSwitchPort(curDev, myIfaceName(link, cur));
      if (myPort?.routedPort) continue;
      if (myPort && !portAllowsVlan(myPort, vlan)) continue;
      const { device: neigh } = neighborViaLink(state, link, cur);
      if (!neigh) continue;
      if (neigh.id === targetId) {
        if (cur === switchId) return { link, myIfaceName: myIfaceName(link, switchId) };
        const fl = firstLink.get(cur);
        return { link: fl.link, myIfaceName: fl.myIfaceName };
      }
      if ((neigh.type === 'switch' || neigh.type === 'l3switch') && !visited.has(neigh.id)) {
        const nPort = getSwitchPort(neigh, myIfaceName(link, neigh.id));
        if (nPort && !portAllowsVlan(nPort, vlan)) continue;
        visited.add(neigh.id);
        if (cur === switchId) firstLink.set(neigh.id, { link, myIfaceName: myIfaceName(link, switchId) });
        else firstLink.set(neigh.id, firstLink.get(cur));
        queue.push(neigh.id);
      }
    }
  }
  return null;
}

// ---------------- STP (간소화된 802.1D/PVST 계산) ----------------
export function computeStpState(state, device) {
  const result = new Map();
  const ports = device.ports || [];
  if (device.spanningTree?.enabled === false) {
    for (const p of ports) result.set(p.name, p.shutdown ? 'disabled' : 'forwarding');
    return result;
  }
  const bridgePriority = (d) => Number(d.spanningTree?.priority ?? 32768);
  // 스위치 간 링크 인접/세그먼트 수집
  const adj = new Map();
  const segments = [];
  const switches = state.devices.filter(d => (d.type === 'switch' || d.type === 'l3switch') && d.spanningTree?.enabled !== false);
  for (const d of switches) adj.set(d.id, []);
  for (const link of state.links) {
    const a = getDevice(state, link.a.deviceId);
    const b = getDevice(state, link.b.deviceId);
    if (!a || !b || !((a.type === 'switch' || a.type === 'l3switch') && (b.type === 'switch' || b.type === 'l3switch'))) continue;
    const pa = getSwitchPort(a, link.a.ifaceName);
    const pb = getSwitchPort(b, link.b.ifaceName);
    if (!pa || !pb || pa.shutdown || pb.shutdown || pa.routedPort || pb.routedPort) continue;
    segments.push({ aId: a.id, bId: b.id, aPort: pa.name, bPort: pb.name, link });
    adj.get(a.id).push({ to: b.id, myPort: pa.name, neighborPort: pb.name, cost: portCostOf(pa) });
    adj.get(b.id).push({ to: a.id, myPort: pb.name, neighborPort: pa.name, cost: portCostOf(pb) });
  }
  // 디바이스가 속한 컴포넌트와 루트 브리지
  const component = new Set([device.id]);
  const stack = [device.id];
  while (stack.length) {
    const cur = stack.pop();
    for (const e of adj.get(cur) || []) {
      if (!component.has(e.to)) { component.add(e.to); stack.push(e.to); }
    }
  }
  const root = [...component]
    .map(id => getDevice(state, id))
    .sort((x, y) => (bridgePriority(x) - bridgePriority(y)) || String(x.mac).localeCompare(String(y.mac)))[0];
  // 다익스트라 (루트로부터의 경로 비용)
  const dist = new Map([[root.id, 0]]);
  const done = new Set();
  while (done.size < component.size) {
    let best = null;
    for (const id of component) {
      if (done.has(id)) continue;
      const d = dist.get(id) ?? Infinity;
      if (best === null || d < best.d) best = { id, d };
    }
    if (!best || !Number.isFinite(best.d)) break;
    done.add(best.id);
    for (const e of adj.get(best.id) || []) {
      const nd = best.d + e.cost;
      if (nd < (dist.get(e.to) ?? Infinity)) dist.set(e.to, nd);
    }
  }
  // 루트 포트: 루트 비용이 가장 낮은 이웃으로 가는 내 포트
  let rootPort = null;
  if (device.id !== root.id) {
    let bestCost = Infinity;
    for (const e of adj.get(device.id) || []) {
      const total = (dist.get(e.to) ?? Infinity) + e.cost;
      if (total < bestCost) { bestCost = total; rootPort = e.myPort; }
    }
  }
  // 세그먼트별 designated(포워딩) 쪽 판정
  const designated = new Map(); // "deviceId|port" -> boolean
  const segScore = (devId, portName) => {
    const d = getDevice(state, devId);
    const p = getSwitchPort(d, portName);
    return [dist.get(devId) ?? Infinity, Number(p?.stpPriority ?? 128), String(d.mac).toUpperCase()];
  };
  const cmpScore = (x, y) => {
    for (let i = 0; i < x.length; i++) {
      if (x[i] < y[i]) return -1;
      if (x[i] > y[i]) return 1;
    }
    return 0;
  };
  for (const seg of segments) {
    if (!component.has(seg.aId) || !component.has(seg.bId)) continue;
    const sa = segScore(seg.aId, seg.aPort);
    const sb = segScore(seg.bId, seg.bPort);
    const aWins = cmpScore(sa, sb) <= 0;
    designated.set(`${seg.aId}|${seg.aPort}`, aWins);
    designated.set(`${seg.bId}|${seg.bPort}`, !aWins);
  }

  for (const p of ports) {
    if (p.shutdown) { result.set(p.name, 'disabled'); continue; }
    if (device.id === root.id) { result.set(p.name, 'forwarding'); continue; }
    if (p.name === rootPort) { result.set(p.name, 'forwarding'); continue; }
    const link = p.linkId ? state.links.find(l => l.id === p.linkId) : null;
    const neigh = link ? neighborViaLink(state, link, device.id).device : null;
    if (link && (neigh?.type === 'switch' || neigh?.type === 'l3switch') && neigh.spanningTree?.enabled !== false) {
      const isDesig = designated.get(`${device.id}|${p.name}`);
      result.set(p.name, isDesig === false ? 'blocking' : 'forwarding');
    } else {
      result.set(p.name, 'forwarding');
    }
  }
  // LACP EtherChannel: 양쪽 모두 같은 channel-group이면 멤버 전체를 하나의 논리 링크로 취급
  // (루트 포트 멤버가 있거나 designated 쪽이면 전원 forwarding, 아니면 전원 blocking)
  if (device.id !== root.id) {
    const bundles = new Map();
    for (const p of ports) {
      if (p.shutdown || !p.channelGroup || !p.linkId) continue;
      const link = state.links.find(l => l.id === p.linkId);
      if (!link) continue;
      const neigh = neighborViaLink(state, link, device.id).device;
      if (!neigh || (neigh.type !== 'switch' && neigh.type !== 'l3switch')) continue;
      const nPort = getSwitchPort(neigh, myIfaceName(link, neigh.id));
      if (!nPort || nPort.channelGroup !== p.channelGroup) continue;
      const key = `${neigh.id}|${p.channelGroup}`;
      if (!bundles.has(key)) bundles.set(key, []);
      bundles.get(key).push(p);
    }
    for (const members of bundles.values()) {
      if (members.length < 2) continue;
      const hasRootPort = members.some(m => m.name === rootPort);
      const anyDesignated = members.some(m => designated.get(`${device.id}|${m.name}`) !== false);
      const bundleState = (hasRootPort || anyDesignated) ? 'forwarding' : 'blocking';
      for (const m of members) result.set(m.name, bundleState);
    }
  }
  return result;
}

export const switchHandler = {
  decideEgress(ctx) {
    const { state, device, pdu, isSource, pendingTargetIp, ingressIfaceName, frameSrcMac, frameDstMac, frameVlan } = ctx;
    if (!device.macTable) device.macTable = {};

    // --- SVI(Vlan1) 출발 프레임: 스위치 자체가 송신자인 경우 (관리용 ping 등) ---
    if (isSource) {
      const sviVlan = Number(device.sviVlan ?? 1);
      const net = device.net || {};
      if (!net.ip || !isValidMask(net.mask || '')) {
        return { action: 'drop', reason: 'no-ip', info: `${device.label}: SVI Vlan${sviVlan}has no IP address configured. (interface Vlan${sviVlan} → ip address)` };
      }
      if (device.sviShutdown) {
        return { action: 'drop', reason: 'interface-down', info: `${device.label}: SVI Vlan${sviVlan}is shut down. (no shutdown)` };
      }
      let targetIp;
      if (sameSubnet(net.ip, net.mask, pdu.dstIP)) targetIp = pdu.dstIP;
      else if (net.gateway) targetIp = net.gateway;
      else return { action: 'drop', reason: 'no-gateway', info: `${device.label}: ip default-gateway is not configured.` };
      const knownMac = device.arpCache?.[targetIp];
      if (knownMac) {
        const pName = lookupMac(device, knownMac, sviVlan);
        const link = pName ? linkOfInterface(state, device.id, pName) : null;
        if (link) return { action: 'forward', link, ifaceName: pName, targetIp, frameVlan: sviVlan, info: `${device.label} SVI Vlan${sviVlan} → ${targetIp} (MAC table hit)` };
      }
      const egress = floodFirstHop(state, device.id, targetIp, sviVlan);
      if (!egress) return { action: 'drop', reason: 'switch-no-port', info: `${device.label}: Vlan${sviVlan}: no port to ${targetIp}.` };
      return { action: 'forward', link: egress.link, ifaceName: egress.myIfaceName, targetIp, frameVlan: sviVlan, info: `${device.label} SVI Vlan${sviVlan} → ${targetIp}` };
    }

    const ingressPort = ingressIfaceName ? getSwitchPort(device, ingressIfaceName) : null;
    const effectiveVlan = ingressVlanForPort(ingressPort, frameVlan);
    const stp = computeStpState(state, device);

    if (ingressPort && stp.get(ingressPort.name) === 'blocking') {
      return { action: 'drop', reason: 'stp-blocking', info: `${device.label} ${ingressPort.short}: STP blocking — frame dropped.` };
    }

    // 출발지 MAC 학습 (Port-Security 검사 포함)
    if (frameSrcMac && ingressIfaceName) {
      if (!learnMacChecked(device, frameSrcMac, ingressIfaceName, effectiveVlan)) {
        const sec = ingressPort?.portSecurity;
        return { action: 'drop', reason: 'port-security', info: `${device.label} ${ingressPort?.short || ingressIfaceName}: port-security violation (${frameSrcMac})${sec?.violation === 'shutdown' ? ' — port shutdown' : ''}` };
      }
    }

    const isBroadcast = !frameDstMac || String(frameDstMac).toLowerCase().startsWith('ff:');
    if (!isBroadcast && frameDstMac) {
      const outName = lookupMac(device, frameDstMac, effectiveVlan);
      if (outName) {
        if (outName === ingressIfaceName) {
          return { action: 'drop', reason: 'switch-filter', info: `${device.label}: destination MAC is on the ingress port — frame filtered.` };
        }
        const outPort = getSwitchPort(device, outName);
        if (outPort && portAllowsVlan(outPort, effectiveVlan)) {
          if (stp.get(outName) === 'blocking') {
            return { action: 'drop', reason: 'stp-blocking', info: `${device.label} ${outPort.short}: STP blocking — frame dropped.` };
          }
          const link = linkOfInterface(state, device.id, outName);
          if (link) {
            return { action: 'forward', link, ifaceName: outName, targetIp: pendingTargetIp || pdu.dstIP, frameVlan: effectiveVlan, info: `${device.label} MAC table hit Vlan${effectiveVlan} ${normMac(frameDstMac)} → ${outName}` };
          }
        }
      }
    }

    // 알 수 없는 유니캐스트/브로드캐스트 → VLAN 내 플러딩 (도달하는 첫 홉)
    const targetIp = pendingTargetIp || pdu.dstIP;
    const egress = floodFirstHop(state, device.id, targetIp, effectiveVlan);
    if (!egress) {
      return { action: 'drop', reason: 'switch-no-port', info: `${device.label}: Vlan${effectiveVlan}: no forwarding port to ${targetIp}. (not in MAC table / no VLAN path)` };
    }
    if (stp.get(egress.myIfaceName) === 'blocking') {
      return { action: 'drop', reason: 'stp-blocking', info: `${device.label} ${egress.myIfaceName}: STP blocking — frame dropped.` };
    }
    if (frameDstMac && !isBroadcast) learnMac(device, frameDstMac, egress.myIfaceName, effectiveVlan);
    return { action: 'forward', link: egress.link, ifaceName: egress.myIfaceName, targetIp, frameVlan: effectiveVlan, info: `${device.label} Unknown-MAC flooding (Vlan${effectiveVlan}) → ${egress.myIfaceName}` };
  },

  openPorts() { return []; },
};
