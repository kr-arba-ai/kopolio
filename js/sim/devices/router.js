// Router 디바이스 핸들러 — L3 라우팅 결정만 담당 (TTL/ACL/NAT/전송은 코어 엔진이 적용)
import { lookupRoute } from '../../routing.js';
import { getInterface, linkOfInterface } from '../../topology.js';

const ROUTE_NAMES = { C: 'Connected', L: 'Local', S: 'Static', R: 'RIP', O: 'OSPF', D: 'EIGRP', B: 'BGP' };

export const routerHandler = {
  decideEgress(ctx) {
    const { state, device, pdu } = ctx;
    const route = lookupRoute(state, device, pdu.dstIP);
    if (!route) {
      return { action: 'drop', reason: 'no-route', info: `${device.label} (${device.hostname}): ${pdu.dstIP} — no route to destination. (check show ip route)` };
    }
    if (route.type === 'S' && !route.reachable) {
      return { action: 'drop', reason: 'nexthop-unreachable', info: `${device.label}: next hop ${route.nextHop || route.ifaceName} is unreachable.` };
    }
    if (!route.ifaceName) {
      return { action: 'drop', reason: 'no-egress', info: `${device.label}: no outgoing interface.` };
    }
    const outIface = getInterface(device, route.ifaceName);
    const link = linkOfInterface(state, device.id, route.ifaceName);
    const routeTypeName = ROUTE_NAMES[route.type] || route.type;
    return {
      action: 'forward',
      route,
      ifaceName: route.ifaceName,
      link,
      targetIp: route.nextHop || pdu.dstIP,
      info: `${device.label} routing[${routeTypeName}] ${route.network}/${route.prefixLen} → ${outIface?.short || route.ifaceName}`,
    };
  },

  // VTY 라인이 설정돼 있으면 Telnet/SSH 포트를 연다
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
