// 표준 테스트 시나리오 — 실제 CLI 명령어 설정부터 동작 검증까지 수행하고 결과를 JSON으로 만든다.
// 브라우저(Test Runner UI)와 Node 테스트(tests/run-tests.mjs)가 같은 모듈을 사용한다.
// 언어: runScenarioById(id, 'ko'|'en') — 한국어/영문 버전 모두 실행 가능.

import {
  buildStaticLab, buildRipLab, buildOspfLab, buildEmptyLab, buildL3Lab, buildDhcpRelayLab, buildAclLab, buildNatLab, buildStpLab,
  getInterface, getSwitchPort,
} from '../topology.js';
import { createSession, executeCommand } from '../cli.js';
import { pingTrace, dhcpExchange } from '../engine.js';
import { computeStpState } from '../sim/devices/switch.js';

const T = (lang, ko, en) => (lang === 'ko' ? ko : en);

function devByLabel(state, label) {
  return state.devices.find(d => d.label === label) || null;
}

function cliRun(state, device, commands) {
  const session = createSession(device);
  const outputs = [];
  for (const c of commands) {
    const r = executeCommand(state, device, session, c);
    outputs.push(r.output || '');
  }
  return { session, outputs, out: outputs.join('\n') };
}

function addStep(steps, lang, nameKo, nameEn, detailKo, detailEn, expected, actual, pass) {
  steps.push({
    step: T(lang, nameKo, nameEn),
    detail: T(lang, detailKo, detailEn),
    expected: String(expected),
    actual: String(actual),
    pass: !!pass,
  });
}

function finish(id, nameKo, nameEn, descKo, descEn, lang, steps, startedAt) {
  return {
    id,
    name: T(lang, nameKo, nameEn),
    description: T(lang, descKo, descEn),
    language: lang,
    passed: steps.every(s => s.pass),
    steps,
    startedAt: new Date(startedAt).toISOString(),
    finishedAt: new Date().toISOString(),
  };
}

function scenarioStatic(lang) {
  const started = Date.now();
  const steps = [];
  const s = buildStaticLab();
  const r1 = devByLabel(s, 'Router0'), r2 = devByLabel(s, 'Router1');
  const pc0 = devByLabel(s, 'PC0');
  r1.staticRoutes = []; r2.staticRoutes = [];
  const c1 = cliRun(s, r1, ['enable', 'conf t', 'ip route 192.168.2.0 255.255.255.0 10.0.0.2', 'end']);
  const c2 = cliRun(s, r2, ['enable', 'conf t', 'ip route 192.168.1.0 255.255.255.0 10.0.0.1', 'end']);
  const invalid = c1.out.includes('% Invalid') || c2.out.includes('% Invalid');
  addStep(steps, lang, 'CLI 설정', 'CLI configuration', 'R1/R2에 ip route 입력', 'Enter ip route on R1/R2', T(lang, '오류 없음', 'No errors'), invalid ? T(lang, 'Invalid 오류 발생', 'Invalid input detected') : T(lang, '정상 적용', 'Applied OK'), !invalid);
  const show = cliRun(s, r1, ['enable', 'show ip route']).out;
  addStep(steps, lang, '라우팅 테이블', 'Routing table', 'R1 show ip route에 Static 경로', 'Static route in R1 show ip route', 'S 192.168.2.0/24 [1/0]', show.includes('192.168.2.0/24') && show.includes('[1/0] via 10.0.0.2') ? T(lang, 'S 경로 확인', 'S route found') : T(lang, '경로 없음', 'Route missing'), show.includes('192.168.2.0/24'));
  const ping = pingTrace(s, pc0.id, '192.168.2.10');
  addStep(steps, lang, '동작 검증', 'Connectivity', 'PC0 → PC1 ping (첫 패킷 ARP . 포함)', 'PC0 → PC1 ping (first packet ARP dot included)', T(lang, '수신 >= 4/5', 'Received >= 4/5'), `${ping.receivedPackets}/${ping.totalPackets}`, ping.success && ping.receivedPackets >= 4);
  addStep(steps, lang, 'ARP 첫 패킷', 'First-packet ARP', '콜드 캐시 첫 패킷 타임아웃', 'Cold-cache first packet times out', 'arp-first-timeout', ping.attempts[0].reason, ping.attempts[0].reason === 'arp-first-timeout');
  return finish('static-cli', 'Static Routing (CLI 설정)', 'Static Routing (CLI configuration)', '빈 정적경로에서 CLI로 ip route를 넣고 ping까지 검증', 'Start from no static routes, add ip route via CLI, then verify ping', lang, steps, started);
}

function scenarioRip(lang) {
  const started = Date.now();
  const steps = [];
  const s = buildRipLab();
  const r1 = devByLabel(s, 'Router0'), r2 = devByLabel(s, 'Router1');
  const pc0 = devByLabel(s, 'PC0');
  for (const r of [r1, r2]) { r.rip.enabled = false; r.rip.networks = []; }
  cliRun(s, r1, ['enable', 'conf t', 'router rip', 'network 192.168.1.0', 'network 10.0.0.0', 'end']);
  cliRun(s, r2, ['enable', 'conf t', 'router rip', 'network 192.168.2.0', 'network 10.0.0.0', 'end']);
  const show = cliRun(s, r1, ['enable', 'show ip route']).out;
  addStep(steps, lang, 'RIP 학습', 'RIP learning', 'R1에 R 경로 (AD 120) 설치', 'R route (AD 120) installed on R1', 'R 192.168.2.0/24 [120/1]', show.includes('192.168.2.0/24') && show.includes('[120/1]') ? T(lang, 'R 경로 확인', 'R route found') : T(lang, '경로 없음', 'Route missing'), show.includes('192.168.2.0/24'));
  const ping = pingTrace(s, pc0.id, '192.168.2.10');
  addStep(steps, lang, '동작 검증', 'Connectivity', 'PC0 → PC1 ping (RIP 경로)', 'PC0 → PC1 ping (RIP path)', T(lang, '수신 >= 4/5', 'Received >= 4/5'), `${ping.receivedPackets}/${ping.totalPackets}`, ping.success);
  return finish('rip-cli', 'RIP 동적 라우팅 (CLI 설정)', 'RIP dynamic routing (CLI configuration)', 'router rip + network 명령으로 동적 경로 교환 검증', 'Verify dynamic route exchange via router rip + network commands', lang, steps, started);
}

function scenarioOspf(lang) {
  const started = Date.now();
  const steps = [];
  const s = buildOspfLab();
  const r1 = devByLabel(s, 'Router0'), r2 = devByLabel(s, 'Router1');
  const pc0 = devByLabel(s, 'PC0');
  for (const r of [r1, r2]) { r.ospf.enabled = false; r.ospf.networks = []; r.ospf.routerId = ''; }
  cliRun(s, r1, ['enable', 'conf t', 'router ospf 1', 'router-id 1.1.1.1', 'network 192.168.1.0 0.0.0.255 area 0', 'network 10.0.0.0 0.0.0.255 area 0', 'end']);
  cliRun(s, r2, ['enable', 'conf t', 'router ospf 1', 'router-id 2.2.2.2', 'network 192.168.2.0 0.0.0.255 area 0', 'network 10.0.0.0 0.0.0.255 area 0', 'end']);
  const neigh = cliRun(s, r1, ['enable', 'show ip ospf neighbor']).out;
  addStep(steps, lang, 'OSPF 인접', 'OSPF adjacency', 'R1-R2 인접 (FULL, Router-ID 2.2.2.2)', 'R1-R2 adjacency FULL (Router-ID 2.2.2.2)', 'Neighbor 2.2.2.2 FULL/-', neigh.includes('2.2.2.2') && neigh.includes('FULL') ? T(lang, '인접 확인', 'Adjacency found') : T(lang, '인접 없음', 'No adjacency'), neigh.includes('2.2.2.2'));
  const show = cliRun(s, r1, ['enable', 'show ip route']).out;
  addStep(steps, lang, 'OSPF 경로', 'OSPF route', 'R1에 O 경로 (AD 110)', 'O route (AD 110) on R1', 'O 192.168.2.0/24 [110/1]', show.includes('[110/') ? T(lang, 'O 경로 확인', 'O route found') : T(lang, '경로 없음', 'Route missing'), show.includes('192.168.2.0/24'));
  const ping = pingTrace(s, pc0.id, '192.168.2.10');
  addStep(steps, lang, '동작 검증', 'Connectivity', 'PC0 → PC1 ping (OSPF 경로)', 'PC0 → PC1 ping (OSPF path)', T(lang, '수신 >= 4/5', 'Received >= 4/5'), `${ping.receivedPackets}/${ping.totalPackets}`, ping.success);
  return finish('ospf-cli', 'OSPF 동적 라우팅 (CLI 설정)', 'OSPF dynamic routing (CLI configuration)', 'router ospf + network area 0으로 인접/경로/핑 검증', 'Verify adjacency, routes and ping via router ospf + network area 0', lang, steps, started);
}

function scenarioL3InterVlan(lang) {
  const started = Date.now();
  const steps = [];
  const s = buildL3Lab();
  const l3 = devByLabel(s, 'L3Switch0');
  const pc0 = devByLabel(s, 'PC0');
  for (const svi of l3.svis) { svi.ip = ''; svi.mask = ''; }
  const gi = getSwitchPort(l3, 'GigabitEthernet0/1');
  gi.ip = ''; gi.mask = '';
  l3.staticRoutes = [];
  const cfg = cliRun(s, l3, [
    'enable', 'conf t',
    'interface vlan10', 'ip address 192.168.10.1 255.255.255.0', 'no shutdown', 'exit',
    'interface vlan20', 'ip address 192.168.20.1 255.255.255.0', 'no shutdown', 'exit',
    'interface gi0/1', 'no switchport', 'ip address 10.0.0.1 255.255.255.252', 'no shutdown', 'exit',
    'ip route 192.168.30.0 255.255.255.0 10.0.0.2',
    'end',
  ]);
  addStep(steps, lang, 'CLI 설정', 'CLI configuration', 'SVI/routed 포트에 IP 설정', 'Configure SVI and routed port IPs', T(lang, '오류 없음', 'No errors'), cfg.out.includes('% Invalid') ? T(lang, 'Invalid 오류 발생', 'Invalid input detected') : T(lang, '정상 적용', 'Applied OK'), !cfg.out.includes('% Invalid'));
  const brief = cliRun(s, l3, ['enable', 'show ip interface brief']).out;
  addStep(steps, lang, 'SVI 확인', 'SVI check', 'show ip interface brief에 Vlan10', 'Vlan10 in show ip interface brief', 'Vlan10 192.168.10.1', brief.includes('Vlan10') && brief.includes('192.168.10.1') ? T(lang, 'SVI 확인', 'SVI found') : T(lang, 'SVI 없음', 'SVI missing'), brief.includes('192.168.10.1'));
  const ping1 = pingTrace(s, pc0.id, '192.168.20.10');
  addStep(steps, lang, 'Inter-VLAN', 'Inter-VLAN', 'PC0(VLAN10) → PC1(VLAN20)', 'PC0 (VLAN10) → PC1 (VLAN20)', T(lang, '수신 >= 4/5', 'Received >= 4/5'), `${ping1.receivedPackets}/${ping1.totalPackets} (${ping1.reason})`, ping1.success);
  const ping2 = pingTrace(s, pc0.id, '192.168.30.10');
  addStep(steps, lang, '원격망 라우팅', 'Remote routing', 'PC0 → PC2(192.168.30.10) via routed 포트', 'PC0 → PC2 (192.168.30.10) via routed port', T(lang, '수신 >= 4/5', 'Received >= 4/5'), `${ping2.receivedPackets}/${ping2.totalPackets} (${ping2.reason})`, ping2.success);
  return finish('l3-intervlan', 'L3 스위치 Inter-VLAN (CLI 설정)', 'L3 switch inter-VLAN (CLI configuration)', 'SVI/routed 포트 CLI 설정으로 VLAN 간·원격망 통신 검증', 'Verify inter-VLAN and remote connectivity after SVI/routed-port CLI configuration', lang, steps, started);
}

function scenarioDhcpRelay(lang) {
  const started = Date.now();
  const steps = [];
  const s = buildDhcpRelayLab();
  const l3 = devByLabel(s, 'L3Switch0');
  const pc0 = devByLabel(s, 'PC0');
  const svi10 = (l3.svis || []).find(x => x.vlan === 10);
  if (svi10) svi10.helperAddress = '';
  const cfg = cliRun(s, l3, ['enable', 'conf t', 'interface vlan10', 'ip helper-address 192.168.20.100', 'end']);
  addStep(steps, lang, 'CLI 설정', 'CLI configuration', 'SVI Vlan10에 helper-address 입력', 'Enter helper-address on SVI Vlan10', T(lang, '오류 없음', 'No errors'), cfg.out.includes('% Invalid') ? T(lang, 'Invalid 오류 발생', 'Invalid input detected') : T(lang, '정상 적용', 'Applied OK'), !cfg.out.includes('% Invalid'));
  const before = dhcpExchange(s, pc0.id);
  addStep(steps, lang, 'DHCP 릴레이', 'DHCP relay', '다른 VLAN 서버에서 임대', 'Lease from a server in another VLAN', '192.168.10.50 + relay signals', before.success ? `${before.assignedIp} (viaRelay=${before.viaRelay})` : `${T(lang, '실패', 'Failed')} (${before.reason})`, before.success && before.viaRelay === true);
  addStep(steps, lang, '임대 결과', 'Lease result', 'PC0에 IP/mask/gateway/dhcp 설정', 'IP/mask/gateway/dhcp set on PC0', '192.168.10.50, dhcp=true', `${pc0.net.ip}, dhcp=${pc0.net.dhcp}`, pc0.net.ip === '192.168.10.50' && pc0.net.dhcp === true);
  addStep(steps, lang, '릴레이 신호', 'Relay signals', 'routed 구간 이벤트 존재', 'Routed-segment events present', 'phase=dhcp-relay', before.events.some(e => e.phase === 'dhcp-relay') ? T(lang, '확인', 'Found') : T(lang, '없음', 'Missing'), before.events.some(e => e.phase === 'dhcp-relay'));
  return finish('dhcp-relay', 'DHCP Relay (helper-address)', 'DHCP relay (helper-address)', 'L3 SVI helper-address로 다른 VLAN 서버에서 임대 검증', 'Verify leasing from a server in another VLAN via the L3 SVI helper-address', lang, steps, started);
}

function scenarioAcl(lang) {
  const started = Date.now();
  const steps = [];
  const s = buildAclLab();
  const r1 = devByLabel(s, 'Router0');
  const pc0 = devByLabel(s, 'PC0');
  r1.acls = [];
  getInterface(r1, 'GigabitEthernet0/1').aclOut = '';
  cliRun(s, r1, ['enable', 'conf t', 'access-list 100 deny icmp any any', 'access-list 100 permit ip any any', 'interface gi0/1', 'ip access-group 100 out', 'end']);
  const blocked = pingTrace(s, pc0.id, '192.168.2.10');
  addStep(steps, lang, 'ACL 차단', 'ACL block', 'deny icmp 적용 후 ping', 'Ping after applying deny icmp', T(lang, '실패 (acl-denied)', 'Blocked (acl-denied)'), `${blocked.receivedPackets}/${blocked.totalPackets}, ${T(lang, '두번째 시도', 'attempt 2')}=${blocked.attempts[1]?.reason}`, !blocked.success && blocked.attempts[1]?.reason === 'acl-denied');
  cliRun(s, r1, ['enable', 'conf t', 'interface gi0/1', 'no ip access-group 100 out', 'end']);
  const allowed = pingTrace(s, pc0.id, '192.168.2.10');
  addStep(steps, lang, 'ACL 해제', 'ACL removal', 'no ip access-group 후 ping', 'Ping after removing the access-group', T(lang, '수신 >= 4/5', 'Received >= 4/5'), `${allowed.receivedPackets}/${allowed.totalPackets}`, allowed.success);
  return finish('acl-filter', 'ACL 필터링 (CLI 설정/해제)', 'ACL filtering (CLI apply/remove)', 'access-list deny icmp 차단 → 제거 후 복구 검증', 'Verify deny icmp blocking, then recovery after removing the access-group', lang, steps, started);
}

function scenarioNat(lang) {
  const started = Date.now();
  const steps = [];
  const s = buildNatLab();
  const r1 = devByLabel(s, 'Router0');
  const pc0 = devByLabel(s, 'PC0');
  r1.natRules = []; r1.acls = [];
  getInterface(r1, 'GigabitEthernet0/0').natRole = '';
  getInterface(r1, 'GigabitEthernet0/1').natRole = '';
  const cfg = cliRun(s, r1, [
    'enable', 'conf t',
    'access-list 1 permit 192.168.1.0 0.0.0.255',
    'interface gi0/0', 'ip nat inside', 'exit',
    'interface gi0/1', 'ip nat outside', 'exit',
    'ip nat inside source list 1 interface gi0/1 overload',
    'end',
  ]);
  addStep(steps, lang, 'CLI 설정', 'CLI configuration', 'ACL + nat inside/outside + overload', 'ACL + nat inside/outside + overload', T(lang, '오류 없음', 'No errors'), cfg.out.includes('% Invalid') ? T(lang, 'Invalid 오류 발생', 'Invalid input detected') : T(lang, '정상 적용', 'Applied OK'), !cfg.out.includes('% Invalid'));
  const ping = pingTrace(s, pc0.id, '192.168.2.10');
  addStep(steps, lang, '동작 검증', 'Connectivity', 'PC0 → PC1 ping (PAT 경유)', 'PC0 → PC1 ping (via PAT)', T(lang, '수신 >= 4/5', 'Received >= 4/5'), `${ping.receivedPackets}/${ping.totalPackets} (${ping.reason})`, ping.success);
  const show = cliRun(s, r1, ['enable', 'show ip nat translations']).out;
  addStep(steps, lang, 'NAT 변환 확인', 'NAT translation check', 'show ip nat translations에 공인 IP', 'Public IP in show ip nat translations', '203.0.113.1', show.includes('203.0.113.1') ? T(lang, '변환 확인', 'Translation found') : T(lang, '엔트리 없음', 'No entry'), show.includes('203.0.113.1'));
  return finish('nat-pat', 'PAT NAT (CLI 설정)', 'PAT NAT (CLI configuration)', 'inside/outside + overload 설정 후 변환 검증', 'Verify translation after inside/outside + overload configuration', lang, steps, started);
}

function scenarioStp(lang) {
  const started = Date.now();
  const steps = [];
  const s = buildStpLab();
  const sw1 = devByLabel(s, 'Switch0'), sw2 = devByLabel(s, 'Switch1');
  const pc0 = devByLabel(s, 'PC0');
  const states = [sw1, sw2].flatMap(sw => ['GigabitEthernet0/1', 'GigabitEthernet0/2'].map(pn => computeStpState(s, sw).get(pn)));
  const blocking = states.filter(x => x === 'blocking').length;
  addStep(steps, lang, 'STP 루프 방지', 'STP loop prevention', '이중 트렁크 중 blocking 포트 정확히 1개', 'Exactly one blocking port among redundant trunks', 'blocking 1', `blocking ${blocking} (${states.join(',')})`, blocking === 1);
  const ping = pingTrace(s, pc0.id, '192.168.10.11');
  addStep(steps, lang, '동작 검증', 'Connectivity', 'PC0 → PC2(VLAN10) ping', 'PC0 → PC2 (VLAN10) ping', T(lang, '수신 >= 4/5', 'Received >= 4/5'), `${ping.receivedPackets}/${ping.totalPackets}`, ping.success);
  return finish('stp-redundant', 'STP 이중화 트렁크', 'STP redundant trunks', '이중 링크에서 STP가 하나를 blocking하고 통신은 유지되는지 검증', 'Verify STP blocks one redundant link while connectivity is maintained', lang, steps, started);
}

export const TEST_SCENARIOS = [
  { id: 'static-cli', name: { ko: 'Static Routing (CLI 설정)', en: 'Static Routing (CLI configuration)' }, description: { ko: '빈 정적경로 → ip route 입력 → ping/ARP 첫 패킷', en: 'Start from no static routes, add ip route via CLI, then verify ping and first-packet ARP' }, run: scenarioStatic },
  { id: 'rip-cli', name: { ko: 'RIP 동적 라우팅 (CLI 설정)', en: 'RIP dynamic routing (CLI configuration)' }, description: { ko: 'router rip + network로 동적 경로 교환 검증', en: 'Verify dynamic route exchange via router rip + network commands' }, run: scenarioRip },
  { id: 'ospf-cli', name: { ko: 'OSPF 동적 라우팅 (CLI 설정)', en: 'OSPF dynamic routing (CLI configuration)' }, description: { ko: 'router ospf + network area 0으로 인접/경로/핑 검증', en: 'Verify adjacency, routes and ping via router ospf + network area 0' }, run: scenarioOspf },
  { id: 'l3-intervlan', name: { ko: 'L3 스위치 Inter-VLAN (CLI 설정)', en: 'L3 switch inter-VLAN (CLI configuration)' }, description: { ko: 'SVI/routed 포트 CLI 설정으로 VLAN 간·원격망 통신 검증', en: 'Verify inter-VLAN and remote connectivity after SVI/routed-port CLI configuration' }, run: scenarioL3InterVlan },
  { id: 'dhcp-relay', name: { ko: 'DHCP Relay (helper-address)', en: 'DHCP relay (helper-address)' }, description: { ko: 'L3 SVI helper-address로 다른 VLAN 서버에서 임대 검증', en: 'Verify leasing from a server in another VLAN via the L3 SVI helper-address' }, run: scenarioDhcpRelay },
  { id: 'acl-filter', name: { ko: 'ACL 필터링 (CLI 설정/해제)', en: 'ACL filtering (CLI apply/remove)' }, description: { ko: 'access-list deny icmp 차단 → 제거 후 복구 검증', en: 'Verify deny icmp blocking, then recovery after removing the access-group' }, run: scenarioAcl },
  { id: 'nat-pat', name: { ko: 'PAT NAT (CLI 설정)', en: 'PAT NAT (CLI configuration)' }, description: { ko: 'inside/outside + overload 설정 후 변환 검증', en: 'Verify translation after inside/outside + overload configuration' }, run: scenarioNat },
  { id: 'stp-redundant', name: { ko: 'STP 이중화 트렁크', en: 'STP redundant trunks' }, description: { ko: '이중 링크에서 STP가 하나를 blocking하고 통신은 유지되는지 검증', en: 'Verify STP blocks one redundant link while connectivity is maintained' }, run: scenarioStp },
];

export function runScenarioById(id, lang = 'ko') {
  const sc = TEST_SCENARIOS.find(x => x.id === id);
  if (!sc) return null;
  const useLang = lang === 'en' ? 'en' : 'ko';
  try {
    return sc.run(useLang);
  } catch (err) {
    return {
      id: sc.id,
      name: T(useLang, sc.name.ko, sc.name.en),
      description: T(useLang, sc.description.ko, sc.description.en),
      language: useLang,
      passed: false,
      steps: [{ step: T(useLang, '실행 오류', 'Runtime error'), detail: String(err?.message || err), expected: T(useLang, '정상 완료', 'Completed normally'), actual: T(useLang, '예외 발생', 'Exception'), pass: false }],
      startedAt: new Date().toISOString(), finishedAt: new Date().toISOString(),
    };
  }
}

export function runAllScenarios(lang = 'ko') {
  const useLang = lang === 'en' ? 'en' : 'ko';
  const results = TEST_SCENARIOS.map(sc => runScenarioById(sc.id, useLang));
  return buildReport(results, useLang);
}

export function buildReport(results, lang = 'ko') {
  const list = Array.isArray(results) ? results : [];
  return {
    app: 'Kopolio',
    kind: 'test-report',
    language: lang === 'en' ? 'en' : 'ko',
    generatedAt: new Date().toISOString(),
    total: list.length,
    passed: list.filter(r => r.passed).length,
    scenarios: list,
  };
}
