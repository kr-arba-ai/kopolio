// 신호 전파 시뮬레이션 코어 (엔진)
// ---------------------------------------------------------------------------
// 디바이스 핸들러(sim/registry.js)의 decideEgress()가 "다음 홉 결정"만 내리고,
// 이 코어가 TTL/ACL/NAT/ARP/물리 전송을 공통 처리해 신호를 홉바이홉 전파한다.
// 새 장비는 핸들러를 등록하기만 하면 되고, 새 신호는 sim/signals.js에 등록한다.

import { isValidIP, ipToInt, intToIP } from '../ip.js';
import {
  getDevice, getInterface, getSwitchPort, linksOfDevice, linkOfInterface, neighborViaLink,
  linkStatus, ownerOfIP, primaryIP,
} from '../topology.js';
import { learnMacChecked, ingressVlanForPort, portAllowsVlan } from './devices/switch.js';
import { evaluateAcl, aclPermitsSource } from '../routing.js';
import { makeSignal, signalSnapshot } from './signals.js';
import { getDeviceHandler } from './registry.js';

function deviceOwnsIP(device, ip) {
  if (!device || !ip) return false;
  if (device.type === 'router') return device.interfaces.some(i => i.ip === ip);
  if (device.type === 'l3switch') {
    if ((device.ports || []).some(p => p.routedPort && p.ip === ip)) return true;
    if ((device.svis || []).some(s => s.ip === ip)) return true;
    return device.net?.ip === ip;
  }
  return device.net?.ip === ip;
}

const isSwitchLike = (d) => !!d && (d.type === 'switch' || d.type === 'l3switch');

function endpointOf(link, deviceId) {
  return link.a.deviceId === deviceId ? link.a : link.b;
}

// L2 브로드캐스트 도메인 트리 (VLAN 인지)
// 시작 디바이스에서 firstLink로 출발해 스위치는 같은 VLAN을 허용하는 포트만으로 플러딩하고,
// 라우터/호스트는 리프다. 각 간선에는 전파되는 VLAN이 실린다.
export function l2BroadcastEdges(state, startDevice, firstLink) {
  const parent = new Map([[startDevice.id, null]]);
  const visited = new Set([startDevice.id]);
  const edges = [];
  const queue = [{ device: startDevice, incomingLinkId: null, isStart: true, vlan: null }];
  while (queue.length) {
    const cur = queue.shift();
    let candidateLinks = [];
    if (cur.isStart) candidateLinks = firstLink ? [firstLink] : linksOfDevice(state, cur.device.id);
    else if (isSwitchLike(cur.device)) {
      candidateLinks = linksOfDevice(state, cur.device.id).filter(l => {
        if (l.id === cur.incomingLinkId) return false;
        const myPort = getSwitchPort(cur.device, endpointOf(l, cur.device.id).ifaceName);
        if (myPort?.routedPort) return false;
        if (cur.vlan === null || cur.vlan === undefined) return true;
        return portAllowsVlan(myPort, cur.vlan);
      });
    }
    for (const link of candidateLinks) {
      const { device: neigh } = neighborViaLink(state, link, cur.device.id);
      if (!neigh || visited.has(neigh.id)) continue;
      // 상대 스위치로 들어갈 때의 유효 VLAN 결정 (트렁크 태그 > 진입 포트 기준)
      let neighVlan = cur.vlan;
      if (isSwitchLike(neigh)) {
        const inPort = getSwitchPort(neigh, endpointOf(link, neigh.id).ifaceName);
        neighVlan = ingressVlanForPort(inPort, cur.vlan);
        // 트렁크 반대편 포트가 이 VLAN을 허용하지 않더라도(설정 오류) 트리는 만들되 전파는 차단됨을
        // 호출부의 port-security/STP가 아닌 VLAN 판정으로 거르려면 여기서 제외한다
        if (inPort && !portAllowsVlan(inPort, neighVlan) && cur.vlan !== null && cur.vlan !== undefined) continue;
      }
      visited.add(neigh.id);
      parent.set(neigh.id, { parentId: cur.device.id, link, vlan: neighVlan, fromIfaceName: endpointOf(link, cur.device.id).ifaceName, toIfaceName: endpointOf(link, neigh.id).ifaceName });
      edges.push({ fromId: cur.device.id, toId: neigh.id, linkId: link.id, link, vlan: neighVlan, fromIfaceName: endpointOf(link, cur.device.id).ifaceName, toIfaceName: endpointOf(link, neigh.id).ifaceName });
      queue.push({ device: neigh, incomingLinkId: link.id, isStart: false, vlan: neighVlan });
    }
  }
  return { edges, parent, visited };
}

function combineParts(parts) {
  // parts: [{events, hops, phase?}] — phase가 있으면 이벤트에 표시
  const events = [];
  const hops = [];
  let base = 0;
  for (const part of parts) {
    for (const e of part.events || []) {
      events.push({ ...e, t: Number((base + e.t).toFixed(3)), phase: part.phase || e.phase });
    }
    for (const h of part.hops || []) hops.push(h);
    const lastT = (part.events || []).reduce((m, e) => Math.max(m, e.t), 0);
    base += lastT;
  }
  return { events, hops };
}

// ---------------------------------------------------------------------------
// IP 패킷 한 개를classification된 신호로 전파한다 (ping/TCP/UDP/DNS/HTTP 공용 기반)
export function tracePacket(state, srcDeviceId, dstIP, opts = {}) {
  const ttlInit = opts.ttl ?? 128;
  const signalType = opts.signalType || 'ICMP_ECHO_REQUEST';
  const protocol = opts.protocol || (signalType.startsWith('TCP') || signalType === 'HTTP_REQUEST' || signalType === 'HTTP_RESPONSE' || signalType === 'TELNET' ? 'TCP'
    : signalType.startsWith('DNS') || signalType.startsWith('DHCP') ? 'UDP' : 'ICMP');
  const eventKind = protocol === 'ICMP' ? 'icmp' : protocol.toLowerCase();

  const hops = [];        // 주 패킷의 물리 전송 구간 (하위호환)
  const signalHops = [];  // ARP 포함 모든 신호 전송 구간
  const events = [];
  let simT = 0;
  const pushEvent = (e) => { events.push({ t: Number(simT.toFixed(3)), ...e }); };

  const src = getDevice(state, srcDeviceId);
  if (!src) return { success: false, reason: 'source-not-found', dstIP, hops, signalHops, events, finalDeviceId: null, visitedRouters: [], ttlInit };
  if (!isValidIP(dstIP)) {
    pushEvent({ kind: 'drop', deviceId: src.id, title: 'Invalid destination IP', info: `${dstIP} is not a valid IP address.`, signal: makeSignal({ type: signalType, dstIP }) });
    return { success: false, reason: 'invalid-dst', dstIP, hops, signalHops, events, finalDeviceId: null, visitedRouters: [], ttlInit };
  }

  const pkt = {
    srcIP: opts.srcIP || primaryIP(src),
    dstIP,
    protocol,
    ttl: ttlInit,
    srcPort: opts.srcPort ?? null,
    dstPort: opts.dstPort ?? null,
    seq: opts.seq ?? null,
    ack: opts.ack ?? null,
    flags: opts.flags || '',
    payload: opts.payload || '',
  };
  const signalBase = makeSignal({
    type: signalType, srcIP: pkt.srcIP, dstIP, srcPort: pkt.srcPort, dstPort: pkt.dstPort,
    ttl: ttlInit, seq: pkt.seq, ack: pkt.ack, flags: pkt.flags, size: opts.size ?? 64, payload: pkt.payload,
  });
  let frameSrcMac = src.mac;
  let frameDstMac = 'ff:ff:ff:ff:ff:ff';
  const snap = (extra = {}) => signalSnapshot(signalBase, {
    srcIP: pkt.srcIP, dstIP: pkt.dstIP, srcMac: frameSrcMac, dstMac: frameDstMac,
    srcPort: pkt.srcPort, dstPort: pkt.dstPort, ttl: pkt.ttl, seq: pkt.seq, ack: pkt.ack, flags: pkt.flags, payload: pkt.payload,
    ...extra,
  });

  pushEvent({
    kind: 'info', deviceId: src.id, signal: snap(),
    title: `${signalBase.label} packet created`,
    info: `${src.label} → ${dstIP} (TTL ${ttlInit})`,
  });

  // NAT 변환 테이블 (런타임 상태 — 직렬화에서 제외되는 _ 접두사 필드)
  const natTable = (router) => {
    if (!router._natTranslations) router._natTranslations = [];
    return router._natTranslations;
  };
  const emitNat = (router, info) => {
    const natSig = makeSignal({ type: 'NAT_TRANSLATION', srcIP: pkt.srcIP, dstIP: pkt.dstIP, srcMac: router.mac, dstMac: frameDstMac, ttl: pkt.ttl });
    pushEvent({ kind: 'nat', deviceId: router.id, signal: natSig, title: `${router.label}: NAT translation`, info });
  };

  // ARP 해결: 캐시 미스 시 실제 브로드캐스트 신호를 L2 도메인에 흘리고 응답을 받아 캐시를 채운다
  function ensureArp(sender, targetIp, firstLink, senderIp) {
    if (!sender.arpCache) sender.arpCache = {};
    if (sender.arpCache[targetIp]) return { mac: sender.arpCache[targetIp], cached: true };
    const tellIp = senderIp || primaryIP(sender);
    if (!tellIp) return { timeout: true };
    const tree = l2BroadcastEdges(state, sender, firstLink);
    const reqSig = makeSignal({ type: 'ARP_REQUEST', srcIP: tellIp, dstIP: targetIp, srcMac: sender.mac, dstMac: 'ff:ff:ff:ff:ff:ff', payload: `who-has ${targetIp} tell ${tellIp}` });
    let owner = null;
    const blockedSwitches = new Set();
    for (const edge of tree.edges) {
      if (blockedSwitches.has(edge.fromId)) continue;
      simT += 0.4;
      const from = getDevice(state, edge.fromId);
      const to = getDevice(state, edge.toId);
      if (isSwitchLike(to)) {
        if (!learnMacChecked(to, sender.mac, edge.toIfaceName, edge.vlan ?? 1)) {
          blockedSwitches.add(to.id);
          continue;
        }
      } else if (to) {
        // ARP Request를 수신한 호스트/라우터는 송신자 IP→MAC을 캐시에 학습한다 (양방향 학습)
        if (!to.arpCache) to.arpCache = {};
        if (!to.arpCache[tellIp]) to.arpCache[tellIp] = sender.mac;
      }
      if (to && deviceOwnsIP(to, targetIp)) owner = to;
      signalHops.push({ fromId: edge.fromId, toId: edge.toId, linkId: edge.linkId, fromIface: edge.fromIfaceName, toIface: edge.toIfaceName, info: `ARP Request: ${targetIp} ?`, signal: { ...reqSig } });
      pushEvent({ kind: 'arp', deviceId: edge.fromId, fromId: edge.fromId, toId: edge.toId, linkId: edge.linkId, signal: { ...reqSig }, title: `ARP Request ${from?.label} → ${to?.label}`, info: `Who has ${targetIp}? (Tell ${tellIp})` });
    }
    if (!owner) {
      pushEvent({ kind: 'arp', deviceId: sender.id, signal: { ...reqSig }, title: 'ARP Timeout', info: `${targetIp} has no ARP reply (no host / different subnet).` });
      return { timeout: true };
    }
    // 응답: owner → sender 역경로
    const chain = [];
    let cur = owner;
    while (cur && cur.id !== sender.id) {
      const p = tree.parent.get(cur.id);
      if (!p) break;
      chain.push({ from: cur, to: getDevice(state, p.parentId), link: p.link, vlan: p.vlan, fromIfaceName: endpointOf(p.link, p.parentId).ifaceName, toIfaceName: endpointOf(p.link, cur.id).ifaceName });
      cur = getDevice(state, p.parentId);
    }
    const repSig = makeSignal({ type: 'ARP_REPLY', srcIP: targetIp, dstIP: tellIp, srcMac: owner.mac, dstMac: sender.mac, payload: `${targetIp} is at ${owner.mac}` });
    let replyBlocked = false;
    for (const step of chain) {
      simT += 0.4;
      if (isSwitchLike(step.to)) {
        if (!learnMacChecked(step.to, owner.mac, endpointOf(step.link, step.to.id).ifaceName, step.vlan ?? 1)) {
          replyBlocked = true;
          break;
        }
      }
      signalHops.push({ fromId: step.from.id, toId: step.to.id, linkId: step.link.id, fromIface: step.fromIfaceName, toIface: step.toIfaceName, info: `ARP Reply: ${targetIp}`, signal: { ...repSig } });
      pushEvent({ kind: 'arp', deviceId: step.from.id, fromId: step.from.id, toId: step.to.id, linkId: step.link.id, signal: { ...repSig }, title: `ARP Reply ${step.from.label} → ${step.to.label}`, info: `${targetIp} is at ${owner.mac}` });
    }
    if (replyBlocked) {
      pushEvent({ kind: 'arp', deviceId: sender.id, signal: { ...reqSig }, title: 'ARP Timeout', info: `${targetIp}: ARP reply blocked (port-security, etc.).` });
      return { timeout: true };
    }
    sender.arpCache[targetIp] = owner.mac;
    return { mac: owner.mac, cached: false };
  }

  let current = src;
  let pendingTargetIp = null;
  let frameVlan = null; // 트렁크를 지나는 프레임의 태그 VLAN (access 진입 시 스위치가 결정)
  let arrivedVia = null;
  const visitedRouters = [];
  const loopGuard = new Map();

  const drop = (device, reason, info) => {
    pushEvent({ kind: 'drop', deviceId: device.id, title: 'Packet dropped', info, signal: snap() });
    return { success: false, reason, dstIP, hops, signalHops, events, finalDeviceId: device.id, visitedRouters, ttlInit, expiredAtDeviceId: device.type === 'router' ? device.id : null, signal: snap() };
  };

  for (let step = 0; step < 60; step++) {
    // --- 라우터 수신: inbound ACL → 인바운드 NAT 변환 ---
    if (current.type === 'router' && arrivedVia) {
      const inIface = getInterface(current, arrivedVia.myIfaceName);
      if (inIface?.aclIn) {
        const res = evaluateAcl(current, inIface.aclIn, { srcIP: pkt.srcIP, dstIP: pkt.dstIP, protocol, srcPort: pkt.srcPort, dstPort: pkt.dstPort });
        if (res && res.action === 'deny') {
          return drop(current, 'acl-denied', `${current.label} ${inIface.short} inbound ACL ${inIface.aclIn} denied (${protocol} ${pkt.srcIP} → ${pkt.dstIP}${res.implicit ? ', implicit deny' : ''})`);
        }
      }
      if (inIface?.natRole === 'outside') {
        const trans = natTable(current).find(tr => tr.globalIp === pkt.dstIP && (tr.protocol === protocol || tr.protocol === 'ICMP') && (tr.globalPort == null || pkt.dstPort == null || tr.globalPort === pkt.dstPort));
        if (trans) {
          const beforeDst = pkt.dstIP;
          pkt.dstIP = trans.localIp;
          if (trans.localPort != null) pkt.dstPort = trans.localPort;
          emitNat(current, `Inbound translation: destination ${beforeDst}${trans.globalPort ? `:${trans.globalPort}` : ''} → ${pkt.dstIP}${pkt.dstPort ? `:${pkt.dstPort}` : ''} (${trans.type === 'static' ? 'static NAT' : 'PAT'})`);
        }
      }
    }

    if (deviceOwnsIP(current, pkt.dstIP)) {
      pushEvent({
        kind: 'deliver', deviceId: current.id, signal: snap(),
        title: 'Packet arrived',
        info: `${current.label} received packet for ${pkt.dstIP} (remaining TTL ${pkt.ttl})`,
      });
      return { success: true, reason: 'delivered', dstIP, hops, signalHops, events, finalDeviceId: current.id, visitedRouters, ttlInit, signal: snap() };
    }

    const guardKey = `${current.id}|${pendingTargetIp || ''}|${pkt.dstIP}|${pkt.srcIP}`;
    const cnt = (loopGuard.get(guardKey) || 0) + 1;
    loopGuard.set(guardKey, cnt);
    if (cnt > 4) return drop(current, 'routing-loop', `${current.label}: routing/forwarding loop detected.`);

    const handler = getDeviceHandler(current.type);
    if (!handler) {
      return drop(current, 'no-handler', `${current.label}: no ${current.type} device handler registered in sim/registry.js.`);
    }
    if (current.type === 'router') {
      const incomingIp = arrivedVia ? (getInterface(current, arrivedVia.myIfaceName)?.ip || '') : '';
      visitedRouters.push({ deviceId: current.id, ip: incomingIp || primaryIP(current) });
    }

    const decision = handler.decideEgress({
      state, device: current,
      pdu: { srcIP: pkt.srcIP, dstIP: pkt.dstIP, protocol, srcPort: pkt.srcPort, dstPort: pkt.dstPort, ttl: pkt.ttl },
      isSource: current.id === src.id,
      ingressIfaceName: arrivedVia?.myIfaceName || '',
      pendingTargetIp,
      frameSrcMac, frameDstMac, frameVlan,
    });
    if (!decision || decision.action === 'drop') {
      return drop(current, decision?.reason || 'no-decision', decision?.info || `${current.label}: cannot forward packet.`);
    }
    if (decision.frameVlan !== undefined && decision.frameVlan !== null) frameVlan = decision.frameVlan;

    if (current.type === 'l3switch' && decision.route) {
      const inPort = arrivedVia ? getSwitchPort(current, arrivedVia.myIfaceName) : null;
      let incomingIp = '';
      if (inPort?.routedPort) incomingIp = inPort.ip || '';
      else if (inPort) {
        const vlan = inPort.mode === 'trunk' ? Number(inPort.nativeVlan || 1) : Number(inPort.accessVlan || 1);
        incomingIp = (current.svis || []).find(s => s.vlan === vlan)?.ip || '';
      }
      visitedRouters.push({ deviceId: current.id, ip: incomingIp || primaryIP(current) });
    }

    // 라우터/L3스위치 라우팅: TTL 감소 후 만료 검사, 라우팅 이벤트 기록
    if (current.type === 'router' || decision.route) {
      pkt.ttl--;
      if (pkt.ttl <= 0) return drop(current, 'ttl-expired', `${current.label}: TTL expired — timeout`);
      const route = decision.route;
      if (route) {
        pushEvent({
          kind: 'routing', deviceId: current.id, signal: snap(),
          title: `${current.label}: routing decision`,
          info: `${route.network}/${route.prefixLen} [${route.ad}/${route.metric}] ${route.nextHop ? `via ${route.nextHop}` : 'directly connected'} → outgoing interface ${route.ifaceName}`,
        });
      }
    }

    const outLink = decision.link || (decision.ifaceName ? linkOfInterface(state, current.id, decision.ifaceName) : null);
    const outIfaceName = decision.ifaceName || (outLink ? endpointOf(outLink, current.id).ifaceName : '');
    if (!outLink) {
      const ifaceLabel = outIfaceName ? getInterface(current, outIfaceName)?.short || outIfaceName : '';
      return drop(current, 'no-link', `${current.label} ${ifaceLabel}: no cable connected.`);
    }
    if (!linkStatus(state, outLink).up) {
      const ifaceLabel = getInterface(current, outIfaceName)?.short || outIfaceName;
      return drop(current, 'link-down', `${current.label} ${ifaceLabel}: link is down (interface shutdown or peer port down).`);
    }
    const { device: nextDevice } = neighborViaLink(state, outLink, current.id);
    if (!nextDevice) return drop(current, 'no-neighbor', `${current.label}: neighbor device not found on link.`);

    // L3 송신자(PC/Router/L3 라우팅)는 다음 홉 MAC을 ARP로 해결한다 (순수 L2 포워딩 스위치는 제외, SVI 발신은 예외)
    if ((current.type !== 'switch' && current.type !== 'l3switch') || current.id === src.id || decision.route) {
      frameSrcMac = current.mac;
      const arpSenderIp = current.type === 'router'
        ? (getInterface(current, outIfaceName)?.ip || primaryIP(current))
        : (decision.egressIp || primaryIP(current));
      const arp = ensureArp(current, decision.targetIp, outLink, arpSenderIp);
      if (arp.timeout) {
        return drop(current, 'arp-timeout', `${current.label}: ARP — ${decision.targetIp} has no ARP reply. (no host or outside the L2 domain)`);
      }
      frameDstMac = arp.mac;
      // PT식 첫 패킷 동작: 송신 호스트가 ARP를 막 익힌 경우, 그 첫 ICMP 패킷은 시간 초과로 떨어진다.
      // (중간 라우터의 ARP는 같은 패킷을 큐잉해 계속 포워딩하므로 해당 없음)
      if (opts.arpFirstPacketDrop && current.id === src.id && !arp.cached) {
        return drop(current, 'arp-first-timeout', `${current.label}: ARP (${decision.targetIp} → ${arp.mac}) — first ICMP packet timed out during ARP resolution; cache filled, following packets will be sent.`);
      }
    }

    // 라우터/L3 송신: 아웃바운드 NAT → 아웃바운드 ACL
    if (current.type === 'router' || (current.type === 'l3switch' && decision.route)) {
      const egressIface = current.type === 'router'
        ? getInterface(current, outIfaceName)
        : (() => {
            const p = getSwitchPort(current, outIfaceName);
            if (p?.routedPort) return p;
            const svi = (current.svis || []).find(s => `Vlan${s.vlan}` === outIfaceName);
            return svi ? { name: outIfaceName, short: outIfaceName, ip: svi.ip || '', natRole: svi.natRole, aclOut: svi.aclOut } : p;
          })();
      if (egressIface?.natRole === 'outside') {
        let translated = false;
        for (const rule of current.natRules || []) {
          if (rule.type === 'static' && rule.local === pkt.srcIP) {
            const table = natTable(current);
            if (!table.some(tr => tr.type === 'static' && tr.localIp === rule.local)) {
              table.push({ type: 'static', localIp: rule.local, globalIp: rule.global, protocol, globalPort: null });
            }
            const before = pkt.srcIP;
            pkt.srcIP = rule.global;
            emitNat(current, `Static NAT translation: source ${before} → ${pkt.srcIP}`);
            translated = true;
            break;
          }
          if (rule.type === 'overload' && rule.ifaceName === egressIface.name && aclPermitsSource(current, rule.list, pkt.srcIP)) {
            const table = natTable(current);
            let trans = table.find(tr => tr.type === 'pat' && tr.localIp === pkt.srcIP && tr.remoteIp === pkt.dstIP && tr.protocol === protocol);
            if (!trans) {
              const globalPort = 61000 + table.filter(tr => tr.type === 'pat').length;
              trans = { type: 'pat', localIp: pkt.srcIP, localPort: pkt.srcPort, globalIp: egressIface.ip, globalPort, remoteIp: pkt.dstIP, protocol };
              table.push(trans);
              const before = `${pkt.srcIP}${pkt.srcPort ? `:${pkt.srcPort}` : ''}`;
              pkt.srcIP = egressIface.ip;
              pkt.srcPort = globalPort;
              emitNat(current, `PAT translation: source ${before} → ${pkt.srcIP}:${globalPort} (interface ${egressIface.short} overload)`);
            } else {
              pkt.srcIP = trans.globalIp;
              pkt.srcPort = trans.globalPort;
            }
            translated = true;
            break;
          }
        }
        void translated;
      }
      if (egressIface?.aclOut) {
        const res = evaluateAcl(current, egressIface.aclOut, { srcIP: pkt.srcIP, dstIP: pkt.dstIP, protocol, srcPort: pkt.srcPort, dstPort: pkt.dstPort });
        if (res && res.action === 'deny') {
          return drop(current, 'acl-denied', `${current.label} ${egressIface.short} outbound ACL ${egressIface.aclOut} denied (${protocol} ${pkt.srcIP} → ${pkt.dstIP}${res.implicit ? ', implicit deny' : ''})`);
        }
      }
    }

    const myEp = endpointOf(outLink, current.id);
    const toEp = endpointOf(outLink, nextDevice.id);
    const transferInfo = decision.info || `${current.label} → ${nextDevice.label}`;
    const hopRec = {
      fromId: current.id, toId: nextDevice.id, linkId: outLink.id,
      fromIface: myEp.ifaceName, toIface: toEp.ifaceName, info: transferInfo, signal: snap(),
    };
    hops.push(hopRec);
    signalHops.push(hopRec);
    simT += outLink.cable === 'fiber' ? 0.4 : 1; // 광케이블 전파 지연이 상대적으로 작음
    pushEvent({
      kind: eventKind, deviceId: current.id, fromId: current.id, toId: nextDevice.id, linkId: outLink.id,
      signal: snap(),
      title: `${signalBase.label} ${current.label} → ${nextDevice.label}`,
      info: transferInfo,
    });
    arrivedVia = { link: outLink, myIfaceName: toEp.ifaceName };
    pendingTargetIp = decision.targetIp;
    current = nextDevice;
  }
  return drop(current, 'step-limit', `${current.label}: maximum hop count exceeded`);
}

export const sendIpPacket = tracePacket;

// ping = ICMP Echo Request + Reply 왕복 (PT식 시퀀스 모델)
// - 송신 호스트의 ARP 캐시가 차 있지 않으면 첫 패킷은 ARP 해결에 사용되어 시간 초과('.')로 떨어진다.
// - 이후 패킷은 캐시가 채워져 '!'를 받는다. 두 번째 ping부터는 전부 '!'다.
// - 라우터에서 드롭되는 실패(no route/TTL/ARP timeout)는 ICMP 에러 신호가 실제 경로로 되돌아온다.
export function pingTrace(state, srcDeviceId, dstIP, opts = {}) {
  const ttl = opts.ttl ?? 128;
  const total = Math.max(1, Math.min(10000, opts.count ?? 5));
  const srcDevice0 = getDevice(state, srcDeviceId);
  const srcIp0 = primaryIP(srcDevice0);

  function oneAttempt(index, dropFirst) {
    const request = tracePacket(state, srcDeviceId, dstIP, {
      ttl, signalType: 'ICMP_ECHO_REQUEST', seq: index, arpFirstPacketDrop: dropFirst,
    });
    const rec = { index, success: false, reason: request.reason, requestSuccess: request.success, request, reply: null, errorTrace: null };
    if (request.success && request.finalDeviceId) {
      if (srcIp0) {
        const reply = tracePacket(state, request.finalDeviceId, srcIp0, {
          ttl, signalType: 'ICMP_ECHO_REPLY', seq: index, srcIP: dstIP,
        });
        rec.reply = reply;
        rec.success = reply.success;
        rec.reason = reply.reason;
      } else {
        rec.success = true;
        rec.reason = 'delivered';
      }
    }
    // ICMP 에러 신호 생성: 중간 라우터에서 거절된 패킷(요청 또는 응답)은 에러 패킷이 그 패킷의 송신자에게 되돌아온다
    if (!rec.success) {
      const errTypeFor = (reason) => ({
        'no-route': 'ICMP_DEST_UNREACHABLE',
        'nexthop-unreachable': 'ICMP_DEST_UNREACHABLE',
        'arp-timeout': 'ICMP_DEST_UNREACHABLE',
        'ttl-expired': 'ICMP_TTL_EXPIRED',
      }[reason]);
      const makeError = (failed, targetIp, segmentOriginId) => {
        if (!failed || failed.success || !targetIp) return null;
        const errType = errTypeFor(failed.reason);
        if (!errType) return null;
        const dropDev = getDevice(state, failed.finalDeviceId);
        if (!dropDev || dropDev.type !== 'router' || dropDev.id === segmentOriginId) return null;
        return tracePacket(state, dropDev.id, targetIp, {
          ttl, signalType: errType, seq: index, srcIP: primaryIP(dropDev) || failed.signal?.srcIP || dstIP,
        });
      };
      rec.errorTrace = makeError(request, srcIp0, srcDeviceId)
        || (rec.reply ? makeError(rec.reply, dstIP, request.finalDeviceId) : null);
    }
    return rec;
  }

  const strip = (rec) => ({ index: rec.index, success: rec.success, reason: rec.reason, requestSuccess: rec.requestSuccess });

  const a1 = oneAttempt(1, opts.arpFirstTimeout !== false);
  const attempts = [strip(a1)];
  let representative = a1;
  let received = 0;

  if (a1.reason === 'arp-first-timeout' && total > 1) {
    const a2 = oneAttempt(2, false);
    attempts.push(strip(a2));
    representative = a2;
    if (a2.success) {
      received = total - 1;
      for (let i = 3; i <= total; i++) attempts.push({ index: i, success: true, reason: 'delivered', requestSuccess: true });
    } else {
      received = 0;
      for (let i = 3; i <= total; i++) attempts.push({ index: i, success: false, reason: a2.reason, requestSuccess: a2.requestSuccess });
    }
  } else {
    received = a1.success ? total : 0;
    for (let i = 2; i <= total; i++) {
      attempts.push({ index: i, success: a1.success, reason: a1.reason, requestSuccess: a1.requestSuccess });
    }
  }

  const success = received > 0;
  const reason = success ? 'delivered' : representative.reason;

  const parts = [];
  if (a1.reason === 'arp-first-timeout') {
    parts.push({ events: a1.request.events, hops: [], phase: 'attempt-1-arp' });
  }
  parts.push({ events: representative.request.events, hops: [], phase: 'request' });
  if (representative.reply) parts.push({ events: representative.reply.events, hops: [], phase: 'reply' });
  if (representative.errorTrace) parts.push({ events: representative.errorTrace.events, hops: [], phase: 'icmp-error' });
  const { events } = combineParts(parts);

  const hops = [...representative.request.hops, ...(representative.reply ? representative.reply.hops : [])];
  const signalHops = [
    ...(a1.reason === 'arp-first-timeout' ? a1.request.signalHops : []),
    ...representative.request.signalHops,
    ...(representative.reply ? representative.reply.signalHops : []),
    ...(representative.errorTrace ? representative.errorTrace.signalHops : []),
  ];

  return {
    success, reason, dstIP,
    request: representative.request, reply: representative.reply,
    errorTrace: representative.errorTrace || null,
    attempts, receivedPackets: received, totalPackets: total,
    firstPacketArpTimeout: a1.reason === 'arp-first-timeout',
    hops, signalHops, events,
    finalDeviceId: representative.request.finalDeviceId,
  };
}

// traceroute: TTL을 1씩 증가시키며 경로 추적
export function tracerouteTrace(state, srcDeviceId, dstIP, maxHops = 15) {
  const hops = [];
  let lastTrace = null;
  for (let ttl = 1; ttl <= maxHops; ttl++) {
    const tr = tracePacket(state, srcDeviceId, dstIP, { ttl, signalType: 'ICMP_ECHO_REQUEST' });
    lastTrace = tr;
    if (tr.success) {
      hops.push({ ttl, ip: dstIP, status: 'reached' });
      break;
    }
    if (tr.reason === 'ttl-expired') {
      const r = tr.visitedRouters[tr.visitedRouters.length - 1];
      hops.push({ ttl, ip: r ? r.ip : '*', status: 'ok' });
      continue;
    }
    const r = tr.visitedRouters[tr.visitedRouters.length - 1];
    if (r && tr.visitedRouters.length >= ttl) hops.push({ ttl, ip: r.ip, status: 'ok' });
    else hops.push({ ttl, ip: '*', status: 'timeout' });
    break;
  }
  return { hops, trace: lastTrace, dstIP };
}

export function buildPingResultLines(trace, count = 5) {
  const total = trace.totalPackets ?? trace.attempts?.length ?? count;
  let received = trace.receivedPackets;
  let body;
  if (Array.isArray(trace.attempts) && trace.attempts.length) {
    body = trace.attempts.map(a => (a.success ? '!' : (a.requestSuccess ? 'U' : '.'))).join('');
    if (received === undefined) received = trace.attempts.filter(a => a.success).length;
  } else {
    received = trace.success ? total : 0;
    body = trace.success ? '!'.repeat(total) : '.'.repeat(total);
  }
  if (received === undefined) received = 0;
  const hopCount = trace.request ? trace.request.hops.length : 0;
  const min = hopCount; const avg = hopCount + 1; const max = hopCount + 3;
  const pct = total > 0 ? Math.floor((received * 100) / total) : 0;
  const summary = received > 0
    ? `Success rate is ${pct} percent (${received}/${total}), round-trip min/avg/max = ${min}/${avg}/${max} ms`
    : `Success rate is 0 percent (0/${total})`;
  return { body, summary };
}

// ---------------------------------------------------------------------------
// 응용 신호 교환 (TCP 핸드셰이크 / HTTP / DNS / DHCP) — 모두 sendIpPacket 위에서 조립
export function openPortsFor(device) {
  return getDeviceHandler(device?.type)?.openPorts?.(device) || [];
}

function mergeSegments(segments) {
  const { events, hops } = combineParts(segments);
  const signalHops = segments.flatMap(s => s.trace?.signalHops || []);
  return { events, hops, signalHops };
}

export function tcpConnect(state, srcDeviceId, dstIP, dstPort = 80, srcPort = 49152) {
  const syn = tracePacket(state, srcDeviceId, dstIP, { signalType: 'TCP_SYN', protocol: 'TCP', srcPort, dstPort, seq: 1000, ack: 0, flags: 'SYN', size: 60 });
  if (!syn.success) {
    return { success: false, reason: syn.reason, stage: 'syn', events: syn.events, hops: syn.hops, signalHops: syn.signalHops, finalDeviceId: syn.finalDeviceId };
  }
  const target = getDevice(state, syn.finalDeviceId);
  const srcIP = primaryIP(getDevice(state, srcDeviceId));
  const svc = openPortsFor(target).find(p => p.port === Number(dstPort) && p.proto === 'tcp');
  if (!svc) {
    const rst = tracePacket(state, target.id, srcIP, { signalType: 'TCP_RST', protocol: 'TCP', srcIP: dstIP, srcPort: Number(dstPort), dstPort: srcPort, seq: 2000, ack: 1001, flags: 'RST,ACK', size: 40 });
    const merged = mergeSegments([
      { events: syn.events, hops: syn.hops, trace: syn, phase: 'tcp-syn' },
      { events: rst.events, hops: rst.hops, trace: rst, phase: 'tcp-rst' },
    ]);
    return { success: false, reason: 'tcp-rst', stage: 'rst', service: null, targetDeviceId: target.id, srcPort, ...merged };
  }
  const synAck = tracePacket(state, target.id, srcIP, { signalType: 'TCP_SYN_ACK', protocol: 'TCP', srcIP: dstIP, srcPort: Number(dstPort), dstPort: srcPort, seq: 2000, ack: 1001, flags: 'SYN,ACK', size: 60 });
  if (!synAck.success) {
    const merged = mergeSegments([
      { events: syn.events, hops: syn.hops, trace: syn, phase: 'tcp-syn' },
      { events: synAck.events, hops: synAck.hops, trace: synAck, phase: 'tcp-syn-ack' },
    ]);
    return { success: false, reason: synAck.reason, stage: 'syn-ack', service: svc, targetDeviceId: target.id, srcPort, ...merged };
  }
  const ack = tracePacket(state, srcDeviceId, dstIP, { signalType: 'TCP_ACK', protocol: 'TCP', srcPort, dstPort: Number(dstPort), seq: 1001, ack: 2001, flags: 'ACK', size: 52 });
  const merged = mergeSegments([
    { events: syn.events, hops: syn.hops, trace: syn, phase: 'tcp-syn' },
    { events: synAck.events, hops: synAck.hops, trace: synAck, phase: 'tcp-syn-ack' },
    { events: ack.events, hops: ack.hops, trace: ack, phase: 'tcp-ack' },
  ]);
  return { success: ack.success, reason: ack.reason, stage: 'established', service: svc, targetDeviceId: target.id, srcPort, ...merged };
}

export function httpGet(state, srcDeviceId, dstIP, path = '/', srcPort = 49152, dstPort = 80) {
  const conn = tcpConnect(state, srcDeviceId, dstIP, dstPort, srcPort);
  if (!conn.success) return { ...conn, status: 0, responseBody: '' };
  const srcIP = primaryIP(getDevice(state, srcDeviceId));
  const reqPath = String(path || '/').split('?')[0] || '/';
  const reqSize = 80 + reqPath.length;
  const req = tracePacket(state, srcDeviceId, dstIP, { signalType: 'HTTP_REQUEST', protocol: 'TCP', srcPort, dstPort, seq: 1001, ack: 2001, flags: 'PSH,ACK', size: reqSize, payload: `GET ${reqPath} HTTP/1.1` });
  if (!req.success) {
    const merged = mergeSegments([
      { events: conn.events, hops: conn.hops, trace: conn },
      { events: req.events, hops: req.hops, trace: req, phase: 'http-request' },
    ]);
    return { success: false, reason: req.reason, status: 0, responseBody: '', targetDeviceId: conn.targetDeviceId, ...merged };
  }
  const target = getDevice(state, conn.targetDeviceId);
  const pages = target?.webPages || {};
  const page = pages[reqPath] || ((reqPath === '/' || reqPath === '/index.html') ? pages['/'] : null);
  const statusCode = page ? 200 : 404;
  const resp = tracePacket(state, target.id, srcIP, { signalType: 'HTTP_RESPONSE', protocol: 'TCP', srcIP: dstIP, srcPort: dstPort, dstPort: srcPort, seq: 2001, ack: 1001 + reqSize, flags: 'PSH,ACK', size: 512, payload: `HTTP/1.1 ${statusCode}` });
  const merged = mergeSegments([
    { events: conn.events, hops: conn.hops, trace: conn },
    { events: req.events, hops: req.hops, trace: req, phase: 'http-request' },
    { events: resp.events, hops: resp.hops, trace: resp, phase: 'http-response' },
  ]);
  let body = '';
  if (resp.success) {
    body = page
      ? `HTTP/1.1 200 OK\r\nContent-Type: text/html\r\n\r\n<html><head><title>${page.title || 'Kopolio Web Server'}</title></head><body>${page.body || ''}</body></html>`
      : `HTTP/1.1 404 Not Found\r\nContent-Type: text/html\r\n\r\n<html><body><h1>404 Not Found</h1><p>The requested URL ${reqPath} was not found on this server.</p></body></html>`;
  }
  return { success: resp.success, reason: resp.reason, status: resp.success ? statusCode : 0, responseBody: body, targetDeviceId: conn.targetDeviceId, ...merged };
}

export function dnsQuery(state, srcDeviceId, serverIP, name) {
  const query = tracePacket(state, srcDeviceId, serverIP, { signalType: 'DNS_QUERY', protocol: 'UDP', srcPort: 53000, dstPort: 53, size: 72, payload: `${name} A` });
  if (!query.success) {
    return { success: false, reason: query.reason, answerIp: null, events: query.events, hops: query.hops, signalHops: query.signalHops };
  }
  const server = getDevice(state, query.finalDeviceId);
  const srcIP = primaryIP(getDevice(state, srcDeviceId));
  const handler = getDeviceHandler(server?.type);
  const answerIp = handler?.dnsResolve ? handler.dnsResolve(state, server, name) : null;
  const resp = tracePacket(state, server.id, srcIP, { signalType: 'DNS_RESPONSE', protocol: 'UDP', srcIP: serverIP, srcPort: 53, dstPort: 53000, size: 96, payload: answerIp ? `${name} ${answerIp}` : `NXDOMAIN ${name}` });
  const merged = mergeSegments([
    { events: query.events, hops: query.hops, trace: query, phase: 'dns-query' },
    { events: resp.events, hops: resp.hops, trace: resp, phase: 'dns-response' },
  ]);
  return {
    success: !!answerIp && resp.success,
    reason: answerIp ? resp.reason : 'dns-nxdomain',
    answerIp,
    serverDeviceId: server.id,
    ...merged,
  };
}

// 장비 로컬 시계 (clock set 오버라이드 + 경과 시간 반영)
export function clockNowFor(device) {
  if (device?.clockOverride) {
    const o = device.clockOverride;
    const base = new Date(o.year, o.month - 1, o.day, o.hours, o.minutes, o.seconds);
    return new Date(base.getTime() + Math.max(0, Date.now() - (o.realSetAt || Date.now())));
  }
  return new Date();
}

// NTP 동기화: 클라이언트 → NTP 서버 (UDP/123) 요청/응답 신호 교환 후 시계 기록
export function ntpSync(state, deviceId, serverIp) {
  const dev = getDevice(state, deviceId);
  if (!dev) return { success: false, reason: 'no-device', events: [], hops: [] };
  let targetIp = serverIp || dev.ntpServer || null;
  if (!targetIp) {
    const cand = state.devices.find(d => (d.type === 'server' && d.ntp?.enabled !== false) || d.ntpMaster);
    if (cand) targetIp = primaryIP(cand);
  }
  const dropEvent = (info) => [{ t: 0, kind: 'drop', deviceId: dev.id, title: 'NTP Timeout', info, signal: makeSignal({ type: 'NTP_REQUEST', srcIP: primaryIP(dev), dstIP: targetIp || '' }) }];
  if (!targetIp) return { success: false, reason: 'ntp-no-server', events: dropEvent(`${dev.label}: no NTP server configured.`), hops: [] };
  const server = ownerOfIP(state, targetIp)?.device;
  const isNtpServer = !!server && ((server.type === 'server' && server.ntp?.enabled !== false) || !!server.ntpMaster);
  if (!isNtpServer) {
    return { success: false, reason: 'ntp-not-server', events: dropEvent(`${dev.label}: ${targetIp} is not an NTP server.`), hops: [], serverIp: targetIp };
  }
  const clientIp = primaryIP(dev);
  const req = tracePacket(state, dev.id, targetIp, { signalType: 'NTP_REQUEST', protocol: 'UDP', srcPort: 123, dstPort: 123, size: 48, payload: 'Client Poll' });
  if (!req.success) return { success: false, reason: req.reason, events: req.events, hops: req.hops, signalHops: req.signalHops, serverId: server.id, serverIp: targetIp };
  const serverTime = clockNowFor(server);
  const stratum = server.type === 'server' ? (server.ntp?.stratum || 2) : (server.ntpMaster || 8);
  const resp = tracePacket(state, server.id, clientIp, { signalType: 'NTP_RESPONSE', protocol: 'UDP', srcIP: targetIp, srcPort: 123, dstPort: 123, size: 48, payload: `Stratum ${stratum} ${serverTime.toISOString()}` });
  const merged = mergeSegments([
    { events: req.events, hops: req.hops, trace: req, phase: 'ntp-request' },
    { events: resp.events, hops: resp.hops, trace: resp, phase: 'ntp-response' },
  ]);
  if (resp.success) {
    dev.ntpClock = { serverIp: targetIp, stratum, syncedAt: serverTime.toISOString(), syncedAtEpoch: serverTime.getTime(), syncedReal: Date.now() };
  }
  return { success: resp.success, reason: resp.reason, stratum, serverTime: serverTime.toISOString(), serverId: server.id, serverIp: targetIp, ...merged };
}

// DHCP 4-way handshake (브로드캐스트 도메인 안에서만 동작 — 라우터는 중계하지 않음)
export function dhcpExchange(state, pcId) {
  const events = [];
  const hops = [];
  let t = 0;
  const push = (e) => events.push({ t: Number(t.toFixed(3)), ...e });
  const pc = getDevice(state, pcId);
  if (!pc) return { success: false, reason: 'no-device', events, hops };
  const firstLinks = linksOfDevice(state, pc.id);
  if (!firstLinks.length) {
    push({ kind: 'drop', deviceId: pc.id, title: 'DHCP Discover', info: `${pc.label}: no cable connected.`, signal: makeSignal({ type: 'DHCP_DISCOVER', srcMac: pc.mac, dstMac: 'ff:ff:ff:ff:ff:ff' }) });
    return { success: false, reason: 'no-link', events, hops };
  }
  const tree = l2BroadcastEdges(state, pc, firstLinks[0]);
  const emitEdges = (edges, sigBase, titleFn, info) => {
    const blocked = new Set();
    for (const e of edges) {
      if (blocked.has(e.fromId)) continue;
      const from = getDevice(state, e.fromId);
      const to = getDevice(state, e.toId);
      if (isSwitchLike(to) && sigBase.srcMac && !learnMacChecked(to, sigBase.srcMac, e.toIfaceName, e.vlan ?? 1)) {
        blocked.add(to.id);
        continue;
      }
      t += 1;
      hops.push({ fromId: e.fromId, toId: e.toId, linkId: e.linkId, fromIface: e.fromIfaceName, toIface: e.toIfaceName, info, signal: { ...sigBase } });
      push({ kind: 'dhcp', deviceId: e.fromId, fromId: e.fromId, toId: e.toId, linkId: e.linkId, signal: { ...sigBase }, title: titleFn(from, to), info });
    }
  };

  const discoverSig = makeSignal({ type: 'DHCP_DISCOVER', srcIP: '0.0.0.0', dstIP: '255.255.255.255', srcMac: pc.mac, dstMac: 'ff:ff:ff:ff:ff:ff', srcPort: 68, dstPort: 67, payload: 'DHCPDISCOVER' });
  emitEdges(tree.edges, discoverSig, (f, to) => `DHCP Discover ${f?.label} → ${to?.label}`, 'DHCPDISCOVER (broadcast)');

  const servers = state.devices
    .filter(d => d.type === 'server' && d.dhcpConfig?.enabled && tree.visited.has(d.id))
    .sort((a, b) => a.label.localeCompare(b.label));
  if (!servers.length) {
    // DHCP Relay: 진입 VLAN의 SVI(또는 routed 포트)에 helper-address가 있으면 릴레이 서버로 중계
    let relay = null;
    for (const e of tree.edges) {
      const toDev = getDevice(state, e.toId);
      if (toDev?.type !== 'l3switch') continue;
      const inPort = getSwitchPort(toDev, e.toIfaceName);
      let helper = '';
      let relayIp = '';
      if (inPort?.routedPort) {
        helper = inPort.helperAddress || '';
        relayIp = inPort.ip || '';
      } else {
        const svi = (toDev.svis || []).find(s => s.vlan === Number(e.vlan ?? inPort?.accessVlan ?? 1));
        helper = svi?.helperAddress || '';
        relayIp = svi?.ip || '';
      }
      if (helper) { relay = { device: toDev, helperIp: helper, relayIp, edge: e }; break; }
    }
    if (!relay) {
      push({ kind: 'drop', deviceId: pc.id, signal: { ...discoverSig }, title: 'DHCP Timeout', info: `${pc.label}: no DHCP server found. A DHCP server is required in the same broadcast domain.` });
      return { success: false, reason: 'dhcp-no-server', events, hops };
    }
    const serverDev = ownerOfIP(state, relay.helperIp)?.device;
    if (!serverDev || serverDev.type !== 'server' || !serverDev.dhcpConfig?.enabled) {
      push({ kind: 'drop', deviceId: relay.device.id, signal: { ...discoverSig }, title: 'DHCP Relay Timeout', info: `${relay.device.label}: relay server ${relay.helperIp} is unreachable.` });
      return { success: false, reason: 'dhcp-no-server', events, hops, relayId: relay.device.id, viaRelay: true };
    }
    const rcfg = serverDev.dhcpConfig;
    const used = new Set(state.devices.map(d => primaryIP(d)).filter(Boolean));
    let offeredIp = null;
    const rStart = ipToInt(rcfg.poolStart), rEnd = ipToInt(rcfg.poolEnd);
    if (rStart !== null && rEnd !== null) {
      for (let n = rStart; n <= rEnd; n++) {
        const cand = intToIP(n >>> 0);
        if (!used.has(cand)) { offeredIp = cand; break; }
      }
    }
    if (!offeredIp) {
      push({ kind: 'drop', deviceId: serverDev.id, title: 'DHCP Pool Exhausted', info: `${serverDev.label}: DHCP pool (${rcfg.poolStart}~${rcfg.poolEnd}) is exhausted.` });
      return { success: false, reason: 'dhcp-pool-empty', events, hops, serverId: serverDev.id, relayId: relay.device.id, viaRelay: true };
    }
    // 로컬 구간 경로 (PC ↔ 릴레이)
    const pathToRelay = [];
    let rcur = relay.device;
    while (rcur && rcur.id !== pc.id) {
      const p = tree.parent.get(rcur.id);
      if (!p) break;
      pathToRelay.unshift({ fromId: p.parentId, toId: rcur.id, linkId: p.link.id, link: p.link, fromIfaceName: p.fromIfaceName, toIfaceName: p.toIfaceName });
      rcur = getDevice(state, p.parentId);
    }
    const reverseLocal = pathToRelay.map(e => ({ fromId: e.toId, toId: e.fromId, linkId: e.linkId, link: e.link, fromIfaceName: e.toIfaceName, toIfaceName: e.fromIfaceName }));
    const appendTrace = (trace, phase) => {
      const base = t;
      let max = 0;
      for (const ev of trace.events || []) {
        events.push({ ...ev, t: Number((base + ev.t).toFixed(3)), phase });
        max = Math.max(max, ev.t);
      }
      for (const h of trace.hops || []) hops.push(h);
      t = base + max;
    };
    const failRelay = (reason) => {
      push({ kind: 'drop', deviceId: pc.id, signal: { ...discoverSig }, title: 'DHCP Relay Timeout', info: `${pc.label}: relay(${relay.device.label}) → server(${relay.helperIp}) path failed (${reason})` });
      return { success: false, reason, events, hops, serverId: serverDev.id, relayId: relay.device.id, viaRelay: true };
    };
    const discR = tracePacket(state, relay.device.id, relay.helperIp, { signalType: 'DHCP_DISCOVER', protocol: 'UDP', srcIP: relay.relayIp, srcPort: 67, dstPort: 67, size: 300, payload: `DHCPDISCOVER relay giaddr ${relay.relayIp}` });
    appendTrace(discR, 'dhcp-relay');
    if (!discR.success) return failRelay(discR.reason);
    const offerR = tracePacket(state, serverDev.id, relay.relayIp, { signalType: 'DHCP_OFFER', protocol: 'UDP', srcIP: relay.helperIp, dstIP: relay.relayIp, srcPort: 67, dstPort: 67, size: 300, payload: `yiaddr ${offeredIp}` });
    appendTrace(offerR, 'dhcp-relay');
    if (!offerR.success) return failRelay(offerR.reason);
    const localOfferSig = makeSignal({ type: 'DHCP_OFFER', srcIP: relay.helperIp, dstIP: offeredIp, srcMac: relay.device.mac, dstMac: pc.mac, srcPort: 67, dstPort: 68, payload: `yiaddr ${offeredIp}` });
    emitEdges(reverseLocal, localOfferSig, (f, to) => `DHCP Offer ${f?.label} → ${to?.label}`, `Offer ${offeredIp} (relay, mask ${rcfg.mask}, gw ${rcfg.gateway})`);
    const requestSig = makeSignal({ type: 'DHCP_REQUEST', srcIP: '0.0.0.0', dstIP: '255.255.255.255', srcMac: pc.mac, dstMac: 'ff:ff:ff:ff:ff:ff', srcPort: 68, dstPort: 67, payload: `requested ${offeredIp}` });
    emitEdges(tree.edges, requestSig, (f, to) => `DHCP Request ${f?.label} → ${to?.label}`, `Request ${offeredIp} (broadcast)`);
    const reqR = tracePacket(state, relay.device.id, relay.helperIp, { signalType: 'DHCP_REQUEST', protocol: 'UDP', srcIP: relay.relayIp, srcPort: 67, dstPort: 67, size: 300, payload: `requested ${offeredIp}` });
    appendTrace(reqR, 'dhcp-relay');
    if (!reqR.success) return failRelay(reqR.reason);
    const ackR = tracePacket(state, serverDev.id, relay.relayIp, { signalType: 'DHCP_ACK', protocol: 'UDP', srcIP: relay.helperIp, dstIP: relay.relayIp, srcPort: 67, dstPort: 67, size: 300, payload: `yiaddr ${offeredIp}` });
    appendTrace(ackR, 'dhcp-relay');
    if (!ackR.success) return failRelay(ackR.reason);
    const localAckSig = makeSignal({ type: 'DHCP_ACK', srcIP: relay.helperIp, dstIP: offeredIp, srcMac: relay.device.mac, dstMac: pc.mac, srcPort: 67, dstPort: 68, payload: `yiaddr ${offeredIp}` });
    emitEdges(reverseLocal, localAckSig, (f, to) => `DHCP ACK ${f?.label} → ${to?.label}`, `ACK ${offeredIp}/${rcfg.mask} gw ${rcfg.gateway} (relay)`);
    if (!pc.net) pc.net = {};
    pc.net.ip = offeredIp;
    pc.net.mask = rcfg.mask;
    pc.net.gateway = rcfg.gateway;
    pc.net.dhcp = true;
    pc.net.dhcpServer = relay.helperIp;
    pc.net.dnsServer = rcfg.dnsServer || relay.helperIp;
    pc.net.ntpServer = rcfg.ntpServer || relay.helperIp;
    push({ kind: 'deliver', deviceId: pc.id, signal: { ...localAckSig }, title: 'DHCP lease complete (relay)', info: `${pc.label} → ${offeredIp} (mask ${rcfg.mask}, gateway ${rcfg.gateway}, via ${relay.device.label})` });
    return { success: true, reason: 'delivered', assignedIp: offeredIp, mask: rcfg.mask, gateway: rcfg.gateway, serverId: serverDev.id, relayId: relay.device.id, viaRelay: true, events, hops, signalHops: hops };
  }
  const server = servers[0];
  const cfg = server.dhcpConfig;
  // 서버까지의 역경로
  const pathToServer = [];
  let cur = server;
  while (cur && cur.id !== pc.id) {
    const p = tree.parent.get(cur.id);
    if (!p) break;
    pathToServer.unshift({ fromId: p.parentId, toId: cur.id, linkId: p.link.id, link: p.link, fromIfaceName: p.fromIfaceName, toIfaceName: p.toIfaceName });
    cur = getDevice(state, p.parentId);
  }
  const reverse = pathToServer.map(e => ({ fromId: e.toId, toId: e.fromId, linkId: e.linkId, link: e.link, fromIfaceName: e.toIfaceName, toIfaceName: e.fromIfaceName }));

  // 사용되지 않은 임대 IP 선택
  const used = new Set(state.devices.map(d => primaryIP(d)).filter(Boolean));
  let offeredIp = null;
  const start = ipToInt(cfg.poolStart), end = ipToInt(cfg.poolEnd);
  if (start !== null && end !== null) {
    for (let n = start; n <= end; n++) {
      const cand = intToIP(n >>> 0);
      if (!used.has(cand)) { offeredIp = cand; break; }
    }
  }
  if (!offeredIp) {
    push({ kind: 'drop', deviceId: server.id, title: 'DHCP Pool Exhausted', info: `${server.label}: DHCP pool (${cfg.poolStart}~${cfg.poolEnd}) is exhausted.` });
    return { success: false, reason: 'dhcp-pool-empty', events, hops, serverId: server.id };
  }

  const serverIp = primaryIP(server);
  const offerSig = makeSignal({ type: 'DHCP_OFFER', srcIP: serverIp, dstIP: offeredIp, srcMac: server.mac, dstMac: pc.mac, srcPort: 67, dstPort: 68, payload: `yiaddr ${offeredIp}` });
  emitEdges(reverse, offerSig, (f, to) => `DHCP Offer ${f?.label} → ${to?.label}`, `Offer ${offeredIp} (mask ${cfg.mask}, gw ${cfg.gateway})`);

  const requestSig = makeSignal({ type: 'DHCP_REQUEST', srcIP: '0.0.0.0', dstIP: '255.255.255.255', srcMac: pc.mac, dstMac: 'ff:ff:ff:ff:ff:ff', srcPort: 68, dstPort: 67, payload: `requested ${offeredIp}` });
  emitEdges(tree.edges, requestSig, (f, to) => `DHCP Request ${f?.label} → ${to?.label}`, `Request ${offeredIp} (broadcast)`);

  const ackSig = makeSignal({ type: 'DHCP_ACK', srcIP: serverIp, dstIP: offeredIp, srcMac: server.mac, dstMac: pc.mac, srcPort: 67, dstPort: 68, payload: `yiaddr ${offeredIp}` });
  emitEdges(reverse, ackSig, (f, to) => `DHCP ACK ${f?.label} → ${to?.label}`, `ACK ${offeredIp}/${cfg.mask} gw ${cfg.gateway}`);

  if (!pc.net) pc.net = {};
  pc.net.ip = offeredIp;
  pc.net.mask = cfg.mask;
  pc.net.gateway = cfg.gateway;
  pc.net.dhcp = true;
  pc.net.dhcpServer = serverIp;
  pc.net.dnsServer = cfg.dnsServer || serverIp;
  pc.net.ntpServer = cfg.ntpServer || serverIp;
  push({ kind: 'deliver', deviceId: pc.id, signal: { ...ackSig }, title: 'DHCP lease complete', info: `${pc.label} → ${offeredIp} (mask ${cfg.mask}, gateway ${cfg.gateway})` });

  return { success: true, reason: 'delivered', assignedIp: offeredIp, mask: cfg.mask, gateway: cfg.gateway, serverId: server.id, events, hops, signalHops: hops };
}
