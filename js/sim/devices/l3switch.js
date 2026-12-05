// L3Switch 디바이스 핸들러 (KS-9000 멀티레이어 스위치)
// - 같은 VLAN 안에서는 L2 스위칭, VLAN을 넘는 패킷은 SVI/routed 포트로 L3 라우팅한다.
// - 라우팅 결정 자체는 routing.js(RIB)가 하고, 여기서는 경로를 물리 egress로 변환한다.
import { sameSubnet } from '../../ip.js';
import { getSwitchPort, linkOfInterface } from '../../topology.js';
import { lookupRoute, findL3Interface, l3InterfaceList, evaluateAcl } from '../../routing.js';
import { switchHandler, lookupMac, floodFirstHop, ingressVlanForPort, portAllowsVlan } from './switch.js';

function sviFor(device, vlan) {
  return (device.svis || []).find(s => s.vlan === Number(vlan)) || null;
}

const ROUTE_NAMES = { C: 'Connected', L: 'Local', S: 'Static', R: 'RIP', O: 'OSPF', D: 'EIGRP', B: 'BGP' };

function routeEgress(state, device, pdu) {
  const route = lookupRoute(state, device, pdu.dstIP);
  if (!route) {
    return { action: 'drop', reason: 'no-route', info: `${device.label} (${device.hostname}): ${pdu.dstIP} — no route to destination. (check show ip route)` };
  }
  if (route.type === 'S' && !route.reachable) {
    return { action: 'drop', reason: 'nexthop-unreachable', info: `${device.label}: next hop ${route.nextHop || route.ifaceName} is unreachable.` };
  }
  if (!route.ifaceName) {
    return { action: 'drop', reason: 'no-egress', info: `${device.label}: no outgoing L3 interface.` };
  }
  const iface = findL3Interface(device, route.ifaceName);
  if (!iface) {
    return { action: 'drop', reason: 'no-egress', info: `${device.label}: no outgoing L3 interface.` };
  }
  const targetIp = route.nextHop || pdu.dstIP;
  const routeTypeName = ROUTE_NAMES[route.type] || route.type;
  if (iface._svi) {
    const vlan = Number(iface.vlan);
    let link = null;
    let outName = null;
    const knownMac = device.arpCache?.[targetIp];
    if (knownMac) {
      const pn = lookupMac(device, knownMac, vlan);
      const p = pn ? getSwitchPort(device, pn) : null;
      if (p && !p.routedPort && portAllowsVlan(p, vlan)) {
        link = linkOfInterface(state, device.id, pn);
        outName = pn;
      }
    }
    if (!link) {
      const eg = floodFirstHop(state, device.id, targetIp, vlan);
      if (!eg) {
        return { action: 'drop', reason: 'switch-no-port', info: `${device.label}: Vlan${vlan}: no port to ${targetIp}.` };
      }
      link = eg.link;
      outName = eg.myIfaceName;
    }
    void outName;
    return {
      action: 'forward', route, targetIp, link, ifaceName: route.ifaceName, frameVlan: vlan, egressIp: iface.ip, isL3: true,
      info: `${device.label} L3 routing[${routeTypeName}] ${route.network}/${route.prefixLen} → Vlan${vlan} → ${targetIp === pdu.dstIP ? pdu.dstIP : `next hop ${targetIp}`}`,
    };
  }
  const link = linkOfInterface(state, device.id, route.ifaceName);
  return {
    action: 'forward', route, targetIp, link, ifaceName: route.ifaceName, frameVlan: null, egressIp: iface.ip, isL3: true,
    info: `${device.label} L3 routing[${routeTypeName}] ${route.network}/${route.prefixLen} → ${iface.short || route.ifaceName} → ${targetIp === pdu.dstIP ? pdu.dstIP : `next hop ${targetIp}`}`,
  };
}

export const l3switchHandler = {
  decideEgress(ctx) {
    const { state, device, pdu, isSource, ingressIfaceName, frameVlan } = ctx;
    const ingressPort = ingressIfaceName ? getSwitchPort(device, ingressIfaceName) : null;
    const isRoutedIngress = !!ingressPort?.routedPort;
    const ingressVlan = isRoutedIngress ? null : (ingressPort ? ingressVlanForPort(ingressPort, frameVlan) : frameVlan);
    const ingressSvi = ingressVlan !== null && ingressVlan !== undefined ? sviFor(device, ingressVlan) : null;

    // inbound ACL (routed 포트 / 진입 VLAN SVI)
    if (!isSource) {
      const aclName = isRoutedIngress ? ingressPort.aclIn : ingressSvi?.aclIn;
      if (aclName) {
        const res = evaluateAcl(device, aclName, { srcIP: pdu.srcIP, dstIP: pdu.dstIP, protocol: pdu.protocol, srcPort: pdu.srcPort, dstPort: pdu.dstPort });
        if (res?.action === 'deny') {
          const where = isRoutedIngress ? ingressPort.short : `Vlan${ingressVlan}`;
          return { action: 'drop', reason: 'acl-denied', info: `${device.label} ${where} inbound ACL ${aclName} denied (${pdu.protocol} ${pdu.srcIP} → ${pdu.dstIP}${res.implicit ? ', implicit deny' : ''})` };
        }
      }
    }

    if (isSource) {
      const srcIface = l3InterfaceList(device).find(i => i.ip && i.ip === pdu.srcIP) || l3InterfaceList(device).find(i => i.ip);
      if (!srcIface) {
        return { action: 'drop', reason: 'no-ip', info: `${device.label}: no IP configured on L3 interface (SVI/routed port).` };
      }
      const sameSrcSubnet = srcIface.ip && pdu.dstIP && sameSubnet(srcIface.ip, srcIface.mask, pdu.dstIP);
      if (device.ipRouting === false && !sameSrcSubnet) {
        return { action: 'drop', reason: 'no-ip-routing', info: `${device.label}: ip routing is disabled.` };
      }
      return routeEgress(state, device, pdu);
    }

    if (isRoutedIngress) {
      if (device.ipRouting === false) {
        return { action: 'drop', reason: 'no-ip-routing', info: `${device.label}: ip routing is disabled.` };
      }
      return routeEgress(state, device, pdu);
    }

    if (!ingressPort) {
      return routeEgress(state, device, pdu);
    }

    // 스위치포트 진입: 같은 VLAN 안이면 L2 스위칭, 아니면 L3 라우팅
    const dstInIngressSubnet = !!(ingressSvi?.ip && pdu.dstIP && sameSubnet(ingressSvi.ip, ingressSvi.mask, pdu.dstIP));
    if (dstInIngressSubnet || !ingressSvi?.ip) {
      return switchHandler.decideEgress({ ...ctx, frameVlan: ingressVlan });
    }
    if (device.ipRouting === false) {
      return { action: 'drop', reason: 'no-ip-routing', info: `${device.label}: Vlan${ingressVlan} — cannot route to another network (ip routing disabled)` };
    }
    return routeEgress(state, device, pdu);
  },

  openPorts(device) {
    if (device.lineVty && device.lineVty.password) {
      return [
        { port: 23, proto: 'tcp', service: 'telnet' },
        { port: 22, proto: 'tcp', service: 'ssh' },
      ];
    }
    return [];
  },
};
