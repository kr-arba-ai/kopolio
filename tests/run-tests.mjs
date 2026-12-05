// 엔진 + CLI 자동 테스트 (node tests/run-tests.mjs)
import {
  buildStaticLab, buildRipLab, buildOspfLab, buildEmptyLab, buildEigrpLab, buildBgpLab, buildNatLab, buildVlanLab,
  buildL3Lab, buildDhcpRelayLab, buildAclLab, buildStpLab, buildRstpLab,
  getDevice, getInterface, getSwitchPort, resolveSwitchPort, linkStatus, setPcNet, configureInterface, createDevice, addLink,
  freeInterfacesFor, allInterfacesFor, parallelLinkOffset,
} from '../js/topology.js';
import { computeStpState, lookupMac } from '../js/sim/devices/switch.js';
import {
  pingTrace, computeRoutingTable, tracerouteTrace, lookupRoute,
  tcpConnect, httpGet, dnsQuery, dhcpExchange, buildPingResultLines, ntpSync,
} from '../js/engine.js';
import { createSession, executeCommand, promptFor, completeCommand, getHelpText, captureNeighborState, neighborLogLines } from '../js/cli.js';
import { createPcSession, executePcCommand } from '../js/pccli.js';
import { runAllScenarios } from '../js/tests/scenarios.js';
import { makeSignal, classifySignalType } from '../js/sim/signals.js';
import { getDeviceHandler, registerDeviceHandler, registeredDeviceTypes } from '../js/sim/registry.js';

let passed = 0, failed = 0;
function assert(name, cond, extra = '') {
  if (cond) { passed++; console.log(`  ✓ ${name}`); }
  else { failed++; console.log(`  ✗ ${name} ${extra}`); }
}
const byLabel = (state, label) => state.devices.find(d => d.label === label);

console.log('== Static Routing Lab ==');
{
  const s = buildStaticLab();
  const pc0 = byLabel(s, 'PC0'), pc1 = byLabel(s, 'PC1');
  const r1 = byLabel(s, 'Router0');
  const table = computeRoutingTable(s, r1);
  assert('R1 static 경로 설치됨', table.some(r => r.type === 'S' && r.network === '192.168.2.0'), JSON.stringify(table));
  const route = lookupRoute(s, r1, '192.168.2.10');
  assert('R1 → 192.168.2.10 은 Static 경로', route?.type === 'S' && route.nextHop === '10.0.0.2', JSON.stringify(route));
  const ping = pingTrace(s, pc0.id, '192.168.2.10');
  assert('PC0 → PC1 ping 성공', ping.success === true, ping.reason);
  assert('왕복 홉 10개 (요청5+응답5)', ping.hops.length === 10, `hops=${ping.hops.length}`);
  assert('요청 경유 디바이스 순서', ping.request.hops.map(h => getDevice(s, h.toId)?.label).join(',') === 'Switch0,Router0,Router1,Switch1,PC1',
    ping.request.hops.map(h => getDevice(s, h.toId)?.label).join(','));
  const tr = tracerouteTrace(s, pc0.id, '192.168.2.10');
  assert('traceroute 마지막 홉 도달', tr.hops[tr.hops.length - 1].status === 'reached', JSON.stringify(tr.hops));
  assert('traceroute 홉 수 3 (R1,R2,PC1)', tr.hops.length === 3, JSON.stringify(tr.hops));

  // 인터페이스 shutdown → ping 실패
  getInterface(r1, 'GigabitEthernet0/1').shutdown = true;
  const pingDown = pingTrace(s, pc0.id, '192.168.2.10');
  assert('Gi0/1 shutdown 시 ping 실패', pingDown.success === false);
}

console.log('== RIP Lab ==');
{
  const s = buildRipLab();
  const pc0 = byLabel(s, 'PC0');
  const r1 = byLabel(s, 'Router0');
  const table = computeRoutingTable(s, r1);
  assert('R1 에 RIP 경로 학습', table.some(r => r.type === 'R' && r.network === '192.168.2.0'), JSON.stringify(table.map(r => `${r.type}:${r.network}/${r.prefixLen}`)));
  const ping = pingTrace(s, pc0.id, '192.168.2.10');
  assert('RIP ping 성공', ping.success === true, ping.reason);
}

console.log('== OSPF Lab ==');
{
  const s = buildOspfLab();
  const pc0 = byLabel(s, 'PC0');
  const r1 = byLabel(s, 'Router0');
  const table = computeRoutingTable(s, r1);
  assert('R1 에 OSPF 경로 설치', table.some(r => r.type === 'O' && r.network === '192.168.2.0'), JSON.stringify(table.map(r => `${r.type}:${r.network}/${r.prefixLen}`)));
  assert('OSPF AD 110', table.find(r => r.type === 'O')?.ad === 110);
  const ping = pingTrace(s, pc0.id, '192.168.2.10');
  assert('OSPF ping 성공', ping.success === true, ping.reason);
}

console.log('== CLI (빈 랩에서 라우터 설정) ==');
{
  const s = buildEmptyLab();
  const pc = s.devices.find(d => d.type === 'pc');
  const r = s.devices.find(d => d.type === 'router');
  setPcNet(pc, '192.168.1.10', '255.255.255.0', '192.168.1.1');
  const session = createSession(r);
  const run = (input) => executeCommand(s, r, session, input);

  assert('초기 프롬프트 R1>', promptFor(r, session) === 'R1>', promptFor(r, session));
  run('enable');
  assert('enable → Privileged #', promptFor(r, session) === 'R1#', promptFor(r, session));
  const confOut = run('configure terminal').output;
  assert('conf t 안내문', confOut.includes('Enter configuration commands'), confOut);
  assert('Global 프롬프트', promptFor(r, session) === 'R1(config)#', promptFor(r, session));
  run('hostname EDGE1');
  assert('hostname 변경', r.hostname === 'EDGE1' && promptFor(r, session) === 'EDGE1(config)#', promptFor(r, session));
  run('interface gi0/0');
  assert('Interface 프롬프트', promptFor(r, session) === 'EDGE1(config-if)#', promptFor(r, session));
  run('ip address 192.168.1.1 255.255.255.0');
  run('no shutdown');
  const iface = getInterface(r, 'GigabitEthernet0/0');
  assert('ip address + no shutdown 적용', iface.ip === '192.168.1.1' && iface.shutdown === false, JSON.stringify(iface));
  run('exit'); // → global
  run('ip route 192.168.9.0 255.255.255.0 192.168.1.254');
  run('router rip');
  run('network 192.168.1.0');
  run('version 2');
  run('exit');
  run('end');
  assert('end → Privileged', promptFor(r, session) === 'EDGE1#', promptFor(r, session));

  const brief = run('show ip interface brief').output;
  assert('show ip interface brief 에 IP 표시', brief.includes('192.168.1.1') && brief.includes('GigabitEthernet0/0'), brief);
  const routeOut = run('show ip route').output;
  assert('show ip route 에 Connected + Static', routeOut.includes('192.168.1.0/24 is directly connected') && routeOut.includes('192.168.9.0/24'), routeOut);
  const runCfg = run('show running-config').output;
  assert('running-config 에 hostname/interface/rip', runCfg.includes('hostname EDGE1') && runCfg.includes('interface GigabitEthernet0/0') && runCfg.includes('router rip'), runCfg);
  const copyRes = run('copy running-config startup-config');
  assert('copy running-config startup-config [OK]', copyRes.output.includes('[OK]') && !!r.startup);
  const startCfg = run('show startup-config').output;
  assert('startup-config 조회', startCfg.includes('hostname EDGE1'), startCfg);

  const pingRes = run('ping 192.168.1.10');
  assert('CLI ping 메타(애니메이션용 trace) 생성', !!pingRes.meta?.pingInfo?.trace?.success, JSON.stringify(pingRes.meta?.pingInfo?.trace?.success));
  assert('CLI ping: 첫 패킷 ARP 타임아웃 후 성공', pingRes.output.includes('.!!!!') && pingRes.output.includes('Success rate is 80 percent (4/5)'), pingRes.output);

  const trRes = run('traceroute 192.168.1.10');
  assert('CLI traceroute 출력', trRes.output.includes('Tracing the route to'), trRes.output);

  const bad = run('frobnicate');
  assert('잘못된 명령에 % Invalid', bad.output.includes('% Invalid input detected'), bad.output);
  const help = run('?');
  assert('? 도움말 (Priv 모드 명령 나열)', help.output.includes('configure') && help.output.includes('traceroute'), help.output);
}

console.log('== CLI: Static 랩에서 장비 명령 ==');
{
  const s = buildStaticLab();
  const r1 = byLabel(s, 'Router0');
  const session = createSession(r1);
  const run = (input) => executeCommand(s, r1, session, input);
  run('enable');
  const ver = run('show version').output;
  assert('show version 에 Kopolio NetOS/KR-1000', ver.includes('Kopolio NetOS') && ver.includes('KR-1000') && !ver.includes('Cisco'), ver.split('\n')[0]);
  const ping = run('ping 192.168.2.10');
  assert('R1 에서 PC1 ping 성공 (첫 패킷 ARP로 . 하나)', ping.output.includes('Success rate is 80 percent (4/5)'), ping.output);
}

console.log('== 신호 분류 / ARP / 디바이스 레지스트리 ==');
{
  const icmp = makeSignal({ type: 'ICMP_ECHO_REQUEST', srcIP: '192.168.1.10', dstIP: '192.168.2.10' });
  assert('ICMP 신호는 L3/Network로 분류', icmp.layer === 'NETWORK' && icmp.protocol === 'ICMP', JSON.stringify(icmp));
  assert('ICMP 캡슐화 체인 Ethernet>IP>ICMP', icmp.encapsulated.join('>') === 'ETHERNET_FRAME>IP_PACKET>ICMP_ECHO_REQUEST', icmp.encapsulated.join('>'));
  const arp = classifySignalType('ARP_REQUEST');
  assert('ARP 신호는 L2로 분류', arp.layer === 'DATA_LINK' && arp.protocol === 'ARP');

  assert('핸들러 등록됨 (router/switch/server)', !!getDeviceHandler('router') && !!getDeviceHandler('switch') && !!getDeviceHandler('server'));
  registerDeviceHandler('testhub', { decideEgress: () => ({ action: 'drop', reason: 'hub', info: 'hub' }) });
  assert('새 장비 타입 등록 가능', getDeviceHandler('testhub') !== null && registeredDeviceTypes().includes('testhub'));

  const s = buildStaticLab();
  const pc0 = byLabel(s, 'PC0'), pc1 = byLabel(s, 'PC1');
  const ping1 = pingTrace(s, pc0.id, '192.168.2.10');
  const types1 = ping1.events.map(e => e.signal?.type);
  assert('첫 ping에 실제 ARP Request 신호 발생', types1.includes('ARP_REQUEST'), types1.join(','));
  const firstArp = ping1.events.findIndex(e => e.kind === 'arp' && e.signal?.type === 'ARP_REQUEST');
  const firstIcmpMove = ping1.events.findIndex(e => e.kind === 'icmp');
  assert('ARP가 ICMP 전송보다 먼저 발생', firstArp >= 0 && firstIcmpMove > firstArp, `${firstArp}/${firstIcmpMove}`);
  assert('ARP 캐시 학습됨 (PC0→게이트웨이)', !!pc0.arpCache['192.168.1.1'], JSON.stringify(pc0.arpCache));
  const ping2 = pingTrace(s, pc0.id, '192.168.2.10');
  assert('두 번째 ping은 ARP 캐시 히트 (ARP 재전송 없음)', !ping2.events.some(e => e.signal?.type === 'ARP_REQUEST'));
  const deliver = ping1.events.find(e => e.kind === 'deliver');
  assert('도착 이벤트 신호에 TTL/MAC/IP 기록', deliver?.signal?.dstIP === '192.168.2.10' && deliver?.signal?.srcIP === '192.168.1.10' && deliver?.signal?.ttl === 126 && deliver?.signal?.dstMac === pc1.mac, JSON.stringify(deliver?.signal));
}

console.log('== EIGRP / BGP 랩 ==');
{
  const s = buildEigrpLab();
  const pc0 = byLabel(s, 'PC0');
  const r1 = byLabel(s, 'Router0');
  const table = computeRoutingTable(s, r1);
  assert('EIGRP 경로 D 타입 설치', table.some(r => r.type === 'D' && r.network === '192.168.2.0' && r.ad === 90), JSON.stringify(table.map(r => r.type + ':' + r.network)));
  assert('EIGRP ping 성공', pingTrace(s, pc0.id, '192.168.2.10').success);
}
{
  const s = buildBgpLab();
  const pc0 = byLabel(s, 'PC0');
  const r1 = byLabel(s, 'Router0');
  const table = computeRoutingTable(s, r1);
  assert('BGP 경로 B 타입 설치', table.some(r => r.type === 'B' && r.network === '192.168.2.0'), JSON.stringify(table.map(r => r.type + ':' + r.network)));
  assert('BGP ping 성공', pingTrace(s, pc0.id, '192.168.2.10').success);
}

console.log('== passive-interface / 인터페이스 OSPF / 정적(인터페이스) ==');
{
  const s = buildRipLab();
  const r1 = byLabel(s, 'Router0');
  r1.rip.passiveInterfaces.push('GigabitEthernet0/1');
  const table = computeRoutingTable(s, r1);
  assert('RIP passive 시 인접 끊겨 R 경로 없음', !table.some(r => r.type === 'R'));
}
{
  const s = buildOspfLab();
  const r1 = byLabel(s, 'Router0'), r2 = byLabel(s, 'Router1');
  r1.ospf.networks = []; r2.ospf.networks = [];
  for (const [r, pairs] of [[r1, ['GigabitEthernet0/0', 'GigabitEthernet0/1']], [r2, ['GigabitEthernet0/0', 'GigabitEthernet0/1']]]) {
    for (const name of pairs) getInterface(r, name).ospf = { pid: 1, area: 0 };
  }
  assert('인터페이스 단위 ip ospf 로 O 경로 설치', computeRoutingTable(s, r1).some(r => r.type === 'O'));
  assert('인터페이스 OSPF ping 성공', pingTrace(s, byLabel(s, 'PC0').id, '192.168.2.10').success);
}
{
  const s = buildStaticLab();
  const r1 = byLabel(s, 'Router0');
  r1.staticRoutes = [{ network: '192.168.2.0', mask: '255.255.255.0', nextHop: '', ifaceName: 'GigabitEthernet0/1', ad: 1 }];
  assert('ip route <interface> 형태 ping 성공', pingTrace(s, byLabel(s, 'PC0').id, '192.168.2.10').success);
}

console.log('== ACL / NAT ==');
{
  const s = buildStaticLab();
  const r1 = byLabel(s, 'Router0');
  const session = createSession(r1);
  const run = (i) => executeCommand(s, r1, session, i);
  run('enable'); run('configure terminal');
  run('access-list 100 deny icmp any any');
  run('access-list 100 permit ip any any');
  run('interface gi0/1');
  run('ip access-group 100 out');
  run('end');
  const res = pingTrace(s, byLabel(s, 'PC0').id, '192.168.2.10');
  assert('아웃바운드 ACL deny icmp → ping 차단', !res.success && res.reason === 'acl-denied', res.reason);
  const show = run('show access-lists').output;
  assert('show access-lists 에 deny 규칙', show.includes('deny icmp any any'), show);
}
{
  const s = buildNatLab();
  const r1 = byLabel(s, 'Router0');
  const ping = pingTrace(s, byLabel(s, 'PC0').id, '192.168.2.10');
  assert('PAT NAT 랩 ping 성공', ping.success, ping.reason);
  assert('NAT 변환 테이블에 공인 IP 패턴', (r1._natTranslations || []).some(tr => tr.globalIp === '203.0.113.1'), JSON.stringify(r1._natTranslations));
  const session = createSession(r1);
  const show = executeCommand(s, r1, session, 'show ip nat translations').output;
  assert('show ip nat translations 출력', show.includes('203.0.113.1'), show);
}

console.log('== CLI 단축어 / ? / Tab / syslog / 확장 ping ==');
{
  const s = buildStaticLab();
  const r1 = byLabel(s, 'Router0');
  const session = createSession(r1);
  const run = (i) => executeCommand(s, r1, session, i);
  run('enable');
  assert('sh ip ro 단축어 동작', run('sh ip ro').output.includes('Codes:'));
  const h = run('show ip ?').output;
  assert('show ip ? 컨텍스트 도움말', h.includes('protocols') && h.includes('route'), h);
  const amb = run('show i');
  assert('show i 는 Ambiguous', amb.output.includes('% Ambiguous command'), amb.output);
  const comp = completeCommand(r1, session, 'sh ip ro');
  assert('Tab 완성: sh ip ro → show ip route', comp.value.includes('route'), comp.value);
  const compAmb = completeCommand(r1, session, 'show ');
  assert('Tab: show <TAB> 후보 목록', compAmb.candidates.length > 1);

  // 확장 ping (대화형)
  run('ping');
  assert('확장 ping 시작 시 pending', session.pending?.type === 'ping');
  run(''); // Protocol [ip]
  assert('확장 ping 프롬프트 Target IP', promptFor(r1, session).includes('Target IP'), promptFor(r1, session));
  run('192.168.1.10');
  run(''); run(''); run(''); // count, size, timeout
  const fin = run(''); // extended commands [n]
  assert('확장 ping 완료 시 trace 성공', fin.meta?.pingInfo?.trace?.success === true, fin.output);
  assert('확장 ping 후 pending 해제', !session.pending);

  // 기본경로 + Gateway of last resort
  run('configure terminal');
  run('ip route 0.0.0.0 0.0.0.0 10.0.0.2');
  run('end');
  assert('Gateway of last resort 표시', run('show ip route').output.includes('Gateway of last resort is 10.0.0.2'));

  // syslog: Gi0/1 shutdown → 양쪽 라우터에 이벤트
  run('configure terminal');
  run('interface gi0/1');
  const shut = run('shutdown');
  assert('%LINK-5-CHANGED syslog 출력', shut.output.includes('%LINK-5-CHANGED') && shut.output.includes('changed state to down'), shut.output);
  assert('이웃 라우터에도 syslog 이벤트 발생', (shut.meta?.syslogEvents || []).some(e => e.deviceId === byLabel(s, 'Router1').id), JSON.stringify(shut.meta?.syslogEvents));
}

console.log('== show 확장 / TCP·HTTP·DNS·DHCP 신호 ==');
{
  const s = buildOspfLab();
  const r1 = byLabel(s, 'Router0');
  const session = createSession(r1);
  const run = (i) => executeCommand(s, r1, session, i);
  run('enable');
  assert('show ip ospf neighbor 에 R2 표시', run('show ip ospf neighbor').output.includes('2.2.2.2'), run('show ip ospf neighbor').output);
  assert('show cdp neighbors 에 R2 표시', run('show cdp neighbors').output.includes('R2'));
  assert('show ip protocols 에 ospf', run('show ip protocols').output.includes('ospf'));
  const blocks = run('show running-config interface gi0/0').output;
  assert('show running-config interface 필터', blocks.includes('GigabitEthernet0/0') && !blocks.includes('router ospf'), blocks);
}
{
  const s = buildRipLab();
  const r1 = byLabel(s, 'Router0');
  const session = createSession(r1);
  const db = executeCommand(s, r1, session, 'show ip rip database').output;
  assert('show ip rip database', db.includes('192.168.2.0'), db);
}

function buildServerState() {
  const s = buildEmptyLab();
  const pc = s.devices.find(d => d.type === 'pc');
  const router = s.devices.find(d => d.type === 'router');
  const sw = s.devices.find(d => d.type === 'switch');
  const server = createDevice(s, 'server', 620, 220);
  s.devices.push(server);
  addLink(s, { deviceId: server.id, ifaceName: 'FastEthernet0' }, { deviceId: sw.id, ifaceName: 'FastEthernet0/3' }, 'straight');
  configureInterface(router, 'Gi0/0', '192.168.1.1', '255.255.255.0', true);
  setPcNet(pc, '192.168.1.10', '255.255.255.0', '192.168.1.1');
  server.net = { ip: '192.168.1.100', mask: '255.255.255.0', gateway: '192.168.1.1', dhcp: false };
  server.dhcpConfig = { enabled: true, poolStart: '192.168.1.50', poolEnd: '192.168.1.60', mask: '255.255.255.0', gateway: '192.168.1.1' };
  server.dnsRecords = { 'web.local': '192.168.1.100' };
  return { s, pc, server, router };
}
{
  const { s, pc } = buildServerState();
  const http = httpGet(s, pc.id, '192.168.1.100', '/index.html');
  assert('HTTP GET 성공 (200)', http.success && http.status === 200 && http.responseBody.includes('200 OK'), http.reason || '');
  const types = http.events.map(e => e.signal?.type);
  assert('TCP SYN/SYN-ACK/ACK + HTTP 신호 순서', types.includes('TCP_SYN') && types.includes('TCP_SYN_ACK') && types.includes('HTTP_REQUEST') && types.includes('HTTP_RESPONSE'), types.join(','));
  const closed = tcpConnect(s, pc.id, '192.168.1.100', 81);
  assert('닫힌 포트 → TCP RST', !closed.success && closed.reason === 'tcp-rst', closed.reason);
}
{
  const { s, pc } = buildServerState();
  const dns = dnsQuery(s, pc.id, '192.168.1.100', 'web.local');
  assert('DNS 질의 성공', dns.success && dns.answerIp === '192.168.1.100', dns.reason || '');
  const nx = dnsQuery(s, pc.id, '192.168.1.100', 'nope.local');
  assert('없는 이름 → NXDOMAIN', !nx.success && nx.reason === 'dns-nxdomain', nx.reason);
}
{
  const { s, pc } = buildServerState();
  setPcNet(pc, '', '', '');
  const dhcp = dhcpExchange(s, pc.id);
  assert('DHCP 4-way 성공 및 IP 임대', dhcp.success && dhcp.assignedIp === '192.168.1.50' && pc.net.ip === '192.168.1.50' && pc.net.dhcp === true, JSON.stringify(dhcp.assignedIp));
  const types = dhcp.events.map(e => e.signal?.type);
  assert('DHCP Discover→Offer→Request→ACK 순서', types.indexOf('DHCP_DISCOVER') < types.indexOf('DHCP_OFFER') && types.indexOf('DHCP_OFFER') < types.indexOf('DHCP_REQUEST') && types.indexOf('DHCP_REQUEST') < types.indexOf('DHCP_ACK'), types.join(','));
}

console.log('== PT식 ARP 첫 패킷 타임아웃 (.) ==');
{
  const s = buildStaticLab();
  const pc0 = byLabel(s, 'PC0');
  const p1 = pingTrace(s, pc0.id, '192.168.2.10');
  assert('첫 패킷은 ARP 해결 중 타임아웃', p1.attempts[0].success === false && p1.attempts[0].reason === 'arp-first-timeout', JSON.stringify(p1.attempts[0]));
  assert('두 번째 패킷부터 성공', p1.attempts[1].success === true);
  assert('수신 4/5', p1.receivedPackets === 4 && p1.totalPackets === 5, `${p1.receivedPackets}/${p1.totalPackets}`);
  const lines1 = buildPingResultLines(p1);
  assert('표시가 .!!!! (80%)', lines1.body === '.!!!!' && lines1.summary.includes('80 percent (4/5)'), `${lines1.body} / ${lines1.summary}`);
  assert('firstPacketArpTimeout 플래그', p1.firstPacketArpTimeout === true);
  assert('애니메이션 이벤트에 attempt-1-arp 구간 포함', p1.events.some(e => e.phase === 'attempt-1-arp'));

  const p2 = pingTrace(s, pc0.id, '192.168.2.10');
  assert('두 번째 ping은 전부 ! (캐시 웜)', p2.receivedPackets === 5 && buildPingResultLines(p2).body === '!!!!!' && p2.firstPacketArpTimeout === false, buildPingResultLines(p2).body);

  const s3 = buildStaticLab();
  const p3 = pingTrace(s3, byLabel(s3, 'PC0').id, '192.168.2.10', { count: 3 });
  assert('count=3 이면 .!! (2/3)', p3.receivedPackets === 2 && buildPingResultLines(p3).body === '.!!', buildPingResultLines(p3).body);

  const s4 = buildStaticLab();
  const pgw = pingTrace(s4, byLabel(s4, 'PC0').id, '192.168.1.1');
  assert('게이트웨이 핑도 첫 패킷 .', pgw.receivedPackets === 4 && pgw.firstPacketArpTimeout === true, `${pgw.receivedPackets}`);

  const s5 = buildStaticLab();
  const pnone = pingTrace(s5, byLabel(s5, 'PC0').id, '192.168.1.99');
  assert('없는 호스트는 전부 실패 (ARP timeout)', pnone.receivedPackets === 0 && pnone.attempts[0].reason === 'arp-timeout' && buildPingResultLines(pnone).body === '.....', JSON.stringify(pnone.attempts[0]));

  const s6 = buildStaticLab();
  const r1 = byLabel(s6, 'Router0');
  const pr = pingTrace(s6, r1.id, '192.168.2.10');
  assert('라우터 발신 핑도 첫 패킷 .', pr.receivedPackets === 4 && pr.firstPacketArpTimeout === true, `${pr.receivedPackets}`);
}

console.log('== 유기적 신호: ICMP 에러 리턴 / 양방향 ARP 학습 ==');
{
  const s = buildStaticLab();
  const pc0 = byLabel(s, 'PC0'), pc1 = byLabel(s, 'PC1');
  byLabel(s, 'Router1').staticRoutes = []; // R2에 역방향 경로 없음 → 응답 패킷이 R2에서 드롭
  const p = pingTrace(s, pc0.id, '192.168.2.10');
  assert('R2 무경로 드롭 시 ICMP 에러 신호 생성', !!p.errorTrace && p.errorTrace.signal?.type === 'ICMP_DEST_UNREACHABLE', p.errorTrace?.signal?.type || 'none');
  assert('이벤트에 icmp-error 구간 포함', p.events.some(e => e.phase === 'icmp-error'));
  assert('요청은 PC1까지 도달하고 응답이 R2에서 드롭됨', p.request.finalDeviceId === pc1.id && p.reply?.finalDeviceId === byLabel(s, 'Router1').id, `${p.request.finalDeviceId}/${p.reply?.finalDeviceId}`);

  const s2 = buildStaticLab();
  const a = byLabel(s2, 'PC0'), b = byLabel(s2, 'PC1');
  pingTrace(s2, a.id, '192.168.2.10');
  assert('목적지 PC1도 게이트웨이 MAC을 학습 (ARP 양방향)', !!b.arpCache['192.168.2.1'], JSON.stringify(b.arpCache));
  assert('스위치 MAC 테이블 학습됨', Object.keys(byLabel(s2, 'Switch0').macTable).length > 0 && Object.keys(byLabel(s2, 'Switch1').macTable).length > 0);
}

console.log('== L2 스위치 상세 (VLAN/Trunk/STP/CLI/Port-Security/SVI) ==');
{
  const s = buildVlanLab();
  const sw1 = byLabel(s, 'Switch0');
  const pc0 = byLabel(s, 'PC0'), pc2 = byLabel(s, 'PC2');
  assert('스위치 포트 모델 26개 (Fa24+Gi2)', sw1.ports.length === 26, String(sw1.ports.length));
  assert('Fa0/1 access VLAN10, Gi0/1 trunk', getSwitchPort(sw1, 'FastEthernet0/1').accessVlan === 10 && getSwitchPort(sw1, 'GigabitEthernet0/1').mode === 'trunk');
  assert('resolveSwitchPort 약어 fa0/1 gi0/1', resolveSwitchPort(sw1, 'fa0/1')?.name === 'FastEthernet0/1' && resolveSwitchPort(sw1, 'gi0/1')?.name === 'GigabitEthernet0/1');
  const same = pingTrace(s, pc0.id, '192.168.10.11');
  assert('같은 VLAN(10) PC0↔PC1 트렁크 경유 ping 성공', same.success, same.reason);
  assert('MAC 학습: PC0 MAC은 Fa0/1 (Vlan10)', lookupMac(sw1, pc0.mac, 10) === 'FastEthernet0/1', JSON.stringify(sw1.macTable));
  const cross = pingTrace(s, pc0.id, '192.168.20.10');
  assert('다른 VLAN(20) PC2로는 ping 실패', !cross.success);
  assert('VLAN이 다르면 ARP 캐시도 생기지 않음', !pc0.arpCache['192.168.20.10']);
  void pc2;
}
{
  const s = buildVlanLab();
  const sw1 = byLabel(s, 'Switch0');
  getSwitchPort(sw1, 'GigabitEthernet0/1').allowedVlans = [20]; // VLAN10 트렁크 차단
  const res = pingTrace(s, byLabel(s, 'PC0').id, '192.168.10.11');
  assert('트렁크 allowed vlan에서 10 제거 → ARP가 건너가지 못해 실패', !res.success && res.attempts[0].reason === 'arp-timeout', res.reason);
}
{
  const s = buildVlanLab();
  const sw1 = byLabel(s, 'Switch0'), sw2 = byLabel(s, 'Switch1');
  addLink(s, { deviceId: sw1.id, ifaceName: 'GigabitEthernet0/2' }, { deviceId: sw2.id, ifaceName: 'GigabitEthernet0/2' }, 'straight');
  for (const sw of [sw1, sw2]) {
    const p = getSwitchPort(sw, 'GigabitEthernet0/2');
    p.mode = 'trunk'; p.allowedVlans = [10, 20];
  }
  const states = [sw1, sw2].flatMap(sw => ['GigabitEthernet0/1', 'GigabitEthernet0/2'].map(pn => computeStpState(s, sw).get(pn)));
  assert('이중 트렁크 중 정확히 1개 포트 blocking (STP)', states.filter(x => x === 'blocking').length === 1, states.join(','));
  assert('STP blocking이 있어도 ping은 나머지 링크로 성공', pingTrace(s, byLabel(s, 'PC0').id, '192.168.10.11').success);
}
{
  const s = buildRstpLab();
  const sws = s.devices.filter(d => d.type === 'switch');
  assert('RSTP 랩: 전 스위치 mode=rstp', sws.every(sw => sw.spanningTree.mode === 'rstp'), sws.map(sw => sw.spanningTree.mode).join(','));
  assert('RSTP 랩: Switch0가 루트 (priority 4096)', byLabel(s, 'Switch0').spanningTree.priority === 4096);
  const states = sws.flatMap(sw => ['GigabitEthernet0/1', 'GigabitEthernet0/2'].map(pn => computeStpState(s, sw).get(pn)));
  assert('RSTP 랩: discarding 포트 정확히 1개 (내부 blocking)', states.filter(x => x === 'blocking').length === 1, states.join(','));
  assert('RSTP 랩: PC 연결 포트는 portfast (edge)', sws.every(sw => ['FastEthernet0/1', 'FastEthernet0/2'].every(pn => getSwitchPort(sw, pn).portfast === true)));
  assert('RSTP 랩: VLAN10 ping 성공', pingTrace(s, byLabel(s, 'PC0').id, '192.168.10.11').success);
  assert('RSTP 랩 이름/텍스트 영문', s.name.includes('RSTP') && (s.texts || []).some(t => t.text.includes('discarding')));
}
{
  const s = buildEmptyLab();
  const sw = s.devices.find(d => d.type === 'switch');
  const session = createSession(sw);
  const run = (i) => executeCommand(s, sw, session, i);
  assert('스위치 초기 프롬프트 S1>', promptFor(sw, session) === 'S1>', promptFor(sw, session));
  run('enable');
  assert('enable → S1#', promptFor(sw, session) === 'S1#');
  run('conf t');
  run('hostname SW1');
  assert('hostname → SW1(config)#', promptFor(sw, session) === 'SW1(config)#', promptFor(sw, session));
  run('interface fa0/1');
  run('switchport mode access');
  run('switchport access vlan 10');
  run('description UPLINK-PC');
  run('exit');
  run('vlan 20');
  assert('vlan 서브모드 프롬프트', promptFor(sw, session) === 'SW1(config-vlan)#', promptFor(sw, session));
  run('name VOICE');
  run('exit');
  run('interface gi0/1');
  run('switchport mode trunk');
  run('switchport trunk native vlan 99');
  run('switchport trunk allowed vlan add 10,20');
  run('exit');
  run('mac address-table static 00:11:22:33:44:55 vlan 10 interface fa0/1');
  run('ip default-gateway 192.168.1.1');
  run('interface vlan1');
  run('ip address 192.168.1.2 255.255.255.0');
  run('no shutdown');
  run('end');
  const fa1 = getSwitchPort(sw, 'FastEthernet0/1');
  const gi1 = getSwitchPort(sw, 'GigabitEthernet0/1');
  assert('Fa0/1 access vlan10 + description', fa1.accessVlan === 10 && fa1.description === 'UPLINK-PC', JSON.stringify(fa1));
  assert('Gi0/1 trunk native99 allowed 10,20', gi1.mode === 'trunk' && gi1.nativeVlan === 99 && gi1.allowedVlans.includes(10) && gi1.allowedVlans.includes(20), JSON.stringify(gi1));
  assert('VLAN20 이름 VOICE', sw.vlans.find(v => v.id === 20)?.name === 'VOICE');
  assert('정적 MAC 엔트리', sw.macStatic.length === 1 && lookupMac(sw, '00:11:22:33:44:55', 10) === 'FastEthernet0/1');
  assert('SVI Vlan1 IP + default-gateway', sw.net.ip === '192.168.1.2' && sw.net.gateway === '192.168.1.1' && sw.sviShutdown === false);
  assert('show vlan brief 에 VOICE/Fa0/1', run('show vlan brief').output.includes('VOICE') && run('show vlan brief').output.includes('Fa0/1'));
  assert('show interfaces trunk 에 Gi0/1 802.1q', run('show interfaces trunk').output.includes('Gi0/1') && run('show interfaces trunk').output.includes('802.1q'));
  assert('show mac-address-table static', run('sh mac-address-table static').output.includes('00:11:22:33:44:55'));
  const running = run('show running-config').output;
  assert('running-config 에 trunk/SVI', running.includes('switchport mode trunk') && running.includes('interface Vlan1') && running.includes('ip address 192.168.1.2'), running);
}
{
  // SVI ping
  const s = buildEmptyLab();
  const sw = s.devices.find(d => d.type === 'switch');
  const pc = s.devices.find(d => d.type === 'pc');
  setPcNet(pc, '192.168.1.10', '255.255.255.0', '192.168.1.1');
  sw.net = { ip: '192.168.1.2', mask: '255.255.255.0', gateway: '192.168.1.1' };
  sw.sviShutdown = true;
  const down = pingTrace(s, sw.id, '192.168.1.10');
  assert('SVI shutdown이면 스위치 발신 ping 실패', !down.success && down.attempts[0].reason === 'interface-down', down.attempts[0].reason);
  sw.sviShutdown = false;
  const up = pingTrace(s, sw.id, '192.168.1.10');
  assert('SVI up이면 스위치 발신 ping 성공 (ARP 포함)', up.success && up.receivedPackets === 4, up.reason);
}
{
  // Port-Security
  const s = buildVlanLab();
  const pc0 = byLabel(s, 'PC0');
  const sw1 = byLabel(s, 'Switch0');
  const warm = pingTrace(s, pc0.id, '192.168.10.11');
  assert('port-security 전 웜핑 성공', warm.success);
  const session = createSession(sw1);
  const run = (i) => executeCommand(s, sw1, session, i);
  run('enable'); run('conf t');
  run('interface fa0/1');
  run('switchport port-security');
  run('switchport port-security maximum 1');
  run('switchport port-security violation shutdown');
  run('end');
  pc0.mac = '00:AA:BB:CC:DD:99';
  pc0.arpCache = {};
  const res = pingTrace(s, pc0.id, '192.168.10.11');
  assert('새 MAC으로 포트시큐리티 위반 시 ping 실패', !res.success);
  assert('위반 포트 shutdown 됨', getSwitchPort(sw1, 'FastEthernet0/1').shutdown === true);
}

console.log('== 텍스트 노트 / 테스트 랩 ==');
{
  const relay = buildDhcpRelayLab();
  assert('DHCP Relay 랩에 테스트 항목 텍스트 노드', (relay.texts || []).length >= 1 && relay.texts[0].text.includes('DHCP'));
  const l3d = relay.devices.find(d => d.type === 'l3switch');
  assert('DHCP Relay 랩 helper-address 설정됨', l3d.svis.find(s => s.vlan === 10)?.helperAddress === '192.168.20.100');
  const acl = buildAclLab();
  const r1 = byLabel(acl, 'Router0');
  assert('ACL 랩에 deny 규칙 + Gi0/1 적용', r1.acls.length === 1 && getInterface(r1, 'GigabitEthernet0/1').aclOut === '100');
  const stp = buildStpLab();
  assert('STP 랩에 이중 트렁크 + 텍스트 노드', stp.links.length === 6 && (stp.texts || []).length >= 1, `links=${stp.links.length}`);
  const l3lab = buildL3Lab();
  assert('L3 랩에 Inter-VLAN 텍스트 노드', (l3lab.texts || []).some(t => t.text.includes('Inter-VLAN')));
}

console.log('== 표준 시나리오 일괄 검증 (CLI 설정부터 동작까지) ==');
{
  const report = runAllScenarios();
  assert('시나리오 8개 전부 PASS', report.passed === report.total && report.total === 8, `${report.passed}/${report.total}`);
  for (const sc of report.scenarios) {
    assert(`시나리오 ${sc.id}`, sc.passed === true, sc.steps.filter(s => !s.pass).map(s => `${s.step}: ${s.actual}`).join(' / '));
  }
  const reportEn = runAllScenarios('en');
  assert('영문 시나리오 8개 전부 PASS', reportEn.passed === reportEn.total && reportEn.total === 8 && reportEn.language === 'en', `${reportEn.passed}/${reportEn.total}`);
  const enStatic = reportEn.scenarios.find(sc => sc.id === 'static-cli');
  assert('영문 시나리오 단계 문구', enStatic.name.includes('Static Routing') && enStatic.steps[0].actual === 'Applied OK', `${enStatic.name} / ${enStatic.steps[0].actual}`);
}

console.log('== PC Command Prompt / ' + 'Web / NTP' + ' ==');
{
  const s = buildStaticLab();
  const pc0 = byLabel(s, 'PC0');
  const ses = createPcSession();
  const pr = executePcCommand(s, pc0, ses, 'ping 192.168.2.10');
  assert('PC cmd ping 첫 패킷은 ARP 타임아웃 (.!!!!)', pr.meta?.pingInfo?.trace?.attempts?.[0]?.reason === 'arp-first-timeout', JSON.stringify(pr.meta?.pingInfo?.trace?.attempts));
  assert('PC cmd ping 출력 Request timed out 포함', pr.output.includes('Request timed out.'));
  const ic = executePcCommand(s, pc0, ses, 'ipconfig');
  assert('PC cmd ipconfig IPv4 표시', ic.output.includes('IPv4 Address') && ic.output.includes('192.168.1.10'));
  const bad = executePcCommand(s, pc0, ses, 'nosuchcmd123');
  assert('PC cmd 알 수 없는 명령 안내', bad.output.includes('not recognized'));
}
{
  const relay = buildDhcpRelayLab();
  const pc1 = byLabel(relay, 'PC1');
  const http = httpGet(relay, pc1.id, '192.168.20.100', '/');
  assert('HTTP GET / 200 + 본문', http.success && http.status === 200 && http.responseBody.includes('Welcome to Kopolio'), `${http.status} ${http.reason}`);
  const nf = httpGet(relay, pc1.id, '192.168.20.100', '/nope.html');
  assert('HTTP GET 없는 페이지 404', nf.success && nf.status === 404, `${nf.status}`);
  const ntp = ntpSync(relay, pc1.id, '192.168.20.100');
  assert('NTP 동기화 성공 stratum 2', ntp.success && ntp.stratum === 2, `${ntp.reason}`);
  assert('NTP 동기화 후 PC 시계 기록', !!pc1.ntpClock?.serverIp);
}
console.log('== ' + 'Adjacency logs / ' + '?' + ' help' + ' ==');
{
  const o = buildOspfLab();
  const cap = captureNeighborState(o);
  assert('OSPF 인접 1개 계산됨', cap.ospf.size === 1, `size=${cap.ospf.size}`);
  const adj = [...cap.ospf.values()][0];
  const lines = neighborLogLines('ospf', adj, adj.aId, true);
  assert('OSPF ADJCHG FULL 로그 문구', lines.some(l => l.includes('%OSPF-5-ADJCHG') && l.includes('to FULL') && l.includes('Loading Done')), lines.join(' / '));
  const r1 = byLabel(o, 'Router0');
  const rs = createSession(r1);
  assert("'?' 즉시 도움말 (엔터 없이) 키워드 나열", getHelpText(r1, rs, '').includes('enable'));
  assert("'?' 부분 입력 컨텍스트 도움말", getHelpText(r1, rs, 'show ip').length > 0);
}
console.log('== Lab texts are English ==');
{
  const builders = [buildStaticLab, buildRipLab, buildOspfLab, buildEigrpLab, buildBgpLab, buildNatLab, buildVlanLab, buildL3Lab, buildDhcpRelayLab, buildAclLab, buildStpLab, buildRstpLab];
  let ok = true; let bad = '';
  for (const b of builders) {
    const st = b();
    for (const t of (st.texts || [])) if (/[가-힣]/.test(t.text)) { ok = false; bad = t.text; }
  }
  assert('모든 예제 랩 텍스트 노트 영문', ok, bad);
}
console.log('== Port selection / ' + 'parallel links / LACP ==');
{
  const s = buildStaticLab();
  const sw = byLabel(s, 'Switch0');
  const free = freeInterfacesFor(s, sw);
  assert('스위치 자유 포트 전체 목록(포트 지정용)', free.length === 24 && free.includes('FastEthernet0/3') && free.includes('GigabitEthernet0/1'), `n=${free.length}`);
  assert('PC는 포트 1개', allInterfacesFor(byLabel(s, 'PC0')).join(',') === 'FastEthernet0');
  const stpS = buildStpLab();
  const trunks = stpS.links.filter(l => {
    const da = getDevice(stpS, l.a.deviceId), db = getDevice(stpS, l.b.deviceId);
    return da?.type === 'switch' && db?.type === 'switch';
  });
  const offs = trunks.map(l => parallelLinkOffset(stpS, l));
  assert('병렬 링크 순차 오프셋 [-8, +8]', offs.length === 2 && offs[0] === -8 && offs[1] === 8, offs.join(','));
  const single = s.links[0];
  assert('단일 링크 오프셋 0', parallelLinkOffset(s, single) === 0);
}
{
  const s = buildStpLab();
  for (const label of ['Switch0', 'Switch1']) {
    const sw = byLabel(s, label);
    const ses = createSession(sw);
    const run = (i) => executeCommand(s, sw, ses, i);
    run('enable'); run('conf t');
    for (const pn of ['gi0/1', 'gi0/2']) {
      run(`interface ${pn}`);
      run('channel-group 1 mode active');
      run('exit');
    }
    run('end');
    const sum = run('show etherchannel summary');
    assert(`LACP ${label} show etherchannel Po1`, sum.output.includes('Po1') && sum.output.includes('LACP'), sum.output.split('\n').slice(-2).join(' | '));
    const rc = run('show running-config');
    assert(`LACP ${label} running-config channel-group`, rc.output.includes('channel-group 1 mode active'));
  }
  const sw1 = byLabel(s, 'Switch0'), sw2 = byLabel(s, 'Switch1');
  const states = [sw1, sw2].flatMap(sw => ['GigabitEthernet0/1', 'GigabitEthernet0/2'].map(pn => computeStpState(s, sw).get(pn)));
  assert('LACP 번들 멤버는 STP blocking 없음', states.every(x => x === 'forwarding'), states.join(','));
  assert('LACP 번들 있어도 VLAN10 ping 성공', pingTrace(s, byLabel(s, 'PC0').id, '192.168.10.11').success);
}
console.log('== no abbreviations (L3 no switchport / no sh) ==');
{
  const s = buildL3Lab();
  const l3 = s.devices.find(d => d.type === 'l3switch');
  const ses = createSession(l3);
  const run = (i) => executeCommand(s, l3, ses, i);
  run('enable'); run('conf t'); run('interface fa0/3');
  assert("L3 'no sw' Tab 완성 → no switchport", completeCommand(l3, ses, 'no sw').value.startsWith('no switchport'), completeCommand(l3, ses, 'no sw').value);
  assert("L3 'no sh' Tab 완성 → no shutdown", completeCommand(l3, ses, 'no sh').value.startsWith('no shutdown'), completeCommand(l3, ses, 'no sh').value);
  assert("L3 'no ?' 도움말에 switchport 포함", getHelpText(l3, ses, 'no').includes('switchport'));
  run('no switchport');
  const p = getSwitchPort(l3, 'FastEthernet0/3');
  assert('no switchport → routed port', p.routedPort === true);
  run('ip add 10.9.9.1 255.255.255.0');
  assert('ip add 약어로 주소 설정', p.ip === '10.9.9.1', p.ip);
  run('shutdown');
  assert('shutdown 적용', p.shutdown === true);
  run('no sh');
  assert("'no sh' 약어로 shutdown 해제", p.shutdown === false);
}
{
  const s = buildStaticLab();
  const r1 = byLabel(s, 'Router0');
  const ses = createSession(r1);
  const run = (i) => executeCommand(s, r1, ses, i);
  run('enable'); run('conf t'); run('interface gi0/0');
  run('shutdown');
  const iface = getInterface(r1, 'GigabitEthernet0/0');
  run('no shut');
  assert("라우터 'no shut' 약어 해제", iface.shutdown === false);
}

console.log(`\n결과: ${passed} 통과 / ${failed} 실패`);
process.exit(failed ? 1 : 0);
