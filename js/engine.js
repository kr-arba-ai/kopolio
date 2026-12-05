// 엔진 파사드 (하위호환 진입점)
// - 라우팅 테이블/ACL: js/routing.js
// - 신호 전파 코어(ARP/IP/TCP/DHCP...): js/sim/core.js
// 기존 import { pingTrace } from './engine.js' 등은 그대로 동작한다.

export {
  computeRoutingTable, lookupRoute,
  ripAdvertisedSubnets, ospfAdvertisedSubnets, ospfAreaForInterface,
  eigrpAdvertisedSubnets, bgpAdvertisedSubnets, bgpAdjacency,
  passiveInterfaces, neighborIpViaIface,
  l3InterfaceList, findL3Interface,
  findAcl, evaluateAcl, aclPermitsSource,
} from './routing.js';

export {
  tracePacket, sendIpPacket, pingTrace, tracerouteTrace, buildPingResultLines,
  tcpConnect, httpGet, dnsQuery, dhcpExchange, openPortsFor, l2BroadcastEdges,
  ntpSync, clockNowFor,
} from './sim/core.js';
