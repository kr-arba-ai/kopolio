// Kopolio — UI 레이어
// 캔버스(SVG) 토폴로지 편집기 + 디바이스 윈도우(CLI/IP설정) + 시뮬레이션 패널

import {
  createDevice, createEmptyState, getDevice, getInterface, getSwitchPort, getTextNote, addLink, removeLink, removeDevice,
  linksOfDevice, linkStatus, freeInterfaceFor, freeInterfacesFor, allInterfacesFor, parallelLinkOffset, primaryIP, uid,
  buildStaticLab, buildRipLab, buildOspfLab, buildEmptyLab, buildEigrpLab, buildBgpLab, buildNatLab, buildVlanLab,
  buildL3Lab, buildDhcpRelayLab, buildAclLab, buildStpLab, buildRstpLab,
  serializeState, validateState,
} from './topology.js';
import { TEST_SCENARIOS, runScenarioById, runAllScenarios, buildReport } from './tests/scenarios.js';
import { pingTrace, buildPingResultLines, tcpConnect, httpGet, dnsQuery, dhcpExchange, ntpSync } from './engine.js';
import { createSession, executeCommand, promptFor, completeCommand, getHelpText, captureNeighborState, neighborLogLines } from './cli.js';
import { computeStpState } from './sim/devices/switch.js';
import { createPcSession, executePcCommand } from './pccli.js';
import { isValidIP, isValidMask, sameSubnet, ipInWildcard } from './ip.js';

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const SNAP = 10;

// ---------------- 언어 (기본 영문 / 한글 전환) ----------------
let currentLang = 'en';
try {
  const savedLang = localStorage.getItem('kopolio-lang');
  if (savedLang === 'ko' || savedLang === 'en') currentLang = savedLang;
} catch { /* 무시 */ }

const KO_EN = {
  '예제 랩 불러오기': 'Load example labs',
  '새 토폴로지': 'New topology',
  '열기 (.json)…': 'Open (.json)…',
  '저장 (.kopolio.json)': 'Save (.kopolio.json)',
  '빈 랩 (PC–Switch–Router)': 'Empty lab (PC–Switch–Router)',
  '실행 취소': 'Undo',
  '선택 삭제': 'Delete selected',
  '토폴로지 전체 삭제': 'Clear topology',
  '확대': 'Zoom in',
  '축소': 'Zoom out',
  '화면에 맞추기': 'Fit to screen',
  '그리드 표시/숨기기': 'Toggle grid',
  '격자 스냅': 'Snap to grid',
  '시뮬레이션 패널': 'Simulation panel',
  '전체 화면': 'Fullscreen',
  'Ping 도구 (두 디바이스 클릭)': 'Ping tool (click two devices)',
  '선택 도구': 'Select tool',
  '이동(팬) 도구': 'Move (pan) tool',
  '삭제 도구': 'Delete tool',
  'NetOS 명령어 / 사용법': 'NetOS commands / usage',
  '이 프로그램에 대해': 'About',
  '토폴로지:': 'Topology:',
  '· 더블클릭 = 디바이스 설정/CLI 열기': '· Double-click a device to open settings / CLI',
  '케이블을 고른 뒤 디바이스 두 개를 차례로 클릭하세요. 라우터는 연결할 인터페이스를 선택하는 창이 뜹니다.': 'Pick a cable, then click two devices in turn. For routers, an interface picker appears.',
  '주석 · 테스트 항목': 'Notes · test items',
  '준비 중': 'Coming soon',
  '실선': 'Solid',
  '점선': 'Dashed',
  '주황': 'Orange',
  '라우터 더블클릭 → NetOS CLI': 'Double-click a router → NetOS CLI',
  'Realtime 모드': 'Realtime mode',
  '인터페이스 선택': 'Select interface',
  '취소': 'Cancel',
  '저장': 'Save',
  '삭제': 'Delete',
  '텍스트 노트 편집': 'Edit text note',
  'Test Runner — 표준 검증 시나리오': 'Test Runner — standard verification scenarios',
  '아직 실행된 시나리오가 없습니다. 시나리오를 하나씩 실행하거나 전체를 실행하세요.': 'No scenarios run yet. Run them one by one or run all.',
  '전체 실행': 'Run all',
  '전체 결과 JSON 저장': 'Save full report JSON',
  '결과 JSON 불러오기': 'Load report JSON',
  '닫기': 'Close',
  '아직 이벤트가 없습니다. PC의 Command Prompt나 CLI에서': 'No events yet. Run ping from a PC Command Prompt or a CLI',
  '을 실행하면 이목록에 패킷 흐름이 표시됩니다.': ' to see the packet flow here.',
  '이벤트를 클릭하거나 재생하면 신호의 계층·헤더(캡슐화)·주소 정보가 여기에 표시됩니다.': 'Click an event or press Play to inspect its layer, encapsulation and addresses here.',
  '신호 분류': 'Signal classification',
  '신호': 'Signal',
  '예제 랩': 'Example Labs',
  'network 명령만으로 동적 경로 교환': 'Dynamic routes with just network commands',
  'area 0 · router-id 포함': 'area 0 · includes router-id',
  'ip nat inside source list overload 실습': 'ip nat inside source list overload lab',
  'KS-3000 2대 · VLAN 10/20 · Gi 트렁크': '2× KS-3000 · VLAN 10/20 · Gi trunk',
  'KS-9000 · Inter-VLAN + routed 원격망': 'KS-9000 · Inter-VLAN + routed remote network',
  'helper-address 릴레이 임대': 'Lease via helper-address relay',
  'deny icmp 차단 → 해제 후 복구': 'deny icmp block → remove to recover',
  '이중 트렁크 · blocking 포트 확인': 'Redundant trunks · check blocking port',
  '파일': 'File', '편집': 'Edit', '보기': 'View', '도구': 'Tools', '도움말': 'Help',
  '새로 만들기': 'New', '열기': 'Open', '선택': 'Select', '이동': 'Move', '핑': 'Ping', '자르기': 'Cut',
  '맞춤': 'Fit', '시뮬레이션': 'Simulation', '테스트': 'Tests',
  '엔드 디바이스': 'End Devices', '네트워크 장비': 'Network Devices', '주석': 'Annotation', '연결': 'Connections',
  '데스크톱': 'Desktop', '텍스트 노트': 'Text Note', '무선': 'Wireless',
  '재생': 'Play', '일시정지': 'Pause', '단계': 'Step', '리셋': 'Reset', '모든 신호': 'All Signals',
  '클릭 후 캔버스에 배치': 'Click, then click the canvas to place',
  '클릭 후 캔버스에 배치 · 더블클릭 편집': 'Click, then click the canvas to place · double-click to edit',
  'KR-1000 라우터 (NetOS CLI)': 'KR-1000 router (NetOS CLI)',
  'KS-3000 스위치 (L2)': 'KS-3000 switch (L2)',
  'KS-9000 L3 스위치 (SVI/routed)': 'KS-9000 L3 switch (SVI/routed)',
  '동일 기종 연결': 'Same-type devices',
  '라우터–라우터 등': 'Router-to-router, etc.',
  '광케이블': 'Fiber optic',
  '라우터 2대 — Static': 'Two Routers — Static', '라우터 2대 — RIP': 'Two Routers — RIP',
  '라우터 2대 — OSPF': 'Two Routers — OSPF', '라우터 2대 — EIGRP': 'Two Routers — EIGRP', '라우터 2대 — BGP': 'Two Routers — BGP',
  'PAT NAT (오버로드)': 'PAT NAT (overload)', 'VLAN / Trunk 랩': 'VLAN / Trunk Lab',
  'L3 스위치 (Inter-VLAN) 랩': 'L3 Switch (Inter-VLAN) Lab', 'DHCP 릴레이 랩': 'DHCP Relay Lab',
  'ACL 랩': 'ACL Lab', 'STP 이중화 랩': 'STP Redundant Lab', 'RSTP Rapid-PVST 랩': 'RSTP Rapid-PVST Lab',
  '● 실시간': '● Realtime', '▶ 시뮬레이션': '▶ Simulation', '▶ 재생': '▶ Play',
  '⏸ 일시정지': '⏸ Pause', '⏭ 단계': '⏭ Step', '↺ 리셋': '↺ Reset',
  '신호 (분류)': 'Signal (class)', '속도': 'Speed', '선택: 없음': 'Selected: none',
  '라우터 더블클릭 → NetOS CLI': 'Double-click a router → NetOS CLI',
  'discarding 포트(주황) · edge port portfast': 'Discarding port (orange) · edge port portfast',
  '빈 랩 (PC–Switch–Router)': 'Empty lab (PC–Switch–Router)',
  '시간': 'Time', '장비': 'Device', '정보': 'Info',
  '이벤트 로그': 'EVENT LOG', '신호 인스펙터': 'SIGNAL INSPECTOR',
  '실시간 / 시뮬레이션 모드': 'Realtime / Simulation mode',
  '신호 분류별 필터': 'Filter by signal classification',
  'L1 · 물리/캐리어': 'L1 · Physical/Carrier', 'L2 · 이더넷/ARP': 'L2 · Ethernet/ARP', '앱 · DHCP/DNS/HTTP': 'App · DHCP/DNS/HTTP',
  'ARP만': 'ARP only', 'ICMP만': 'ICMP only', 'TCP만': 'TCP only',
  'L1 캐리어': 'L1 Carrier', 'L2 ARP/이더넷': 'L2 ARP/Ethernet',
  '서버': 'Server', '라우터': 'Router', 'L2 스위치': 'L2 Switch', 'L3 스위치': 'L3 Switch',
  '구리 직선': 'Copper Straight', '구리 크로스오버': 'Copper Cross-over', '광섬유': 'Fiber',
  '정적 라우팅': 'Static Routing', 'VLAN / 트렁크': 'VLAN / Trunk',
  'DHCP 릴레이': 'DHCP Relay', 'STP 이중화': 'STP Redundant',
  '확인': 'OK', '최소화': 'Minimize',
  '더블클릭으로 다시 편집 · 드래그로 이동 · 삭제 도구나 Delete 키로 제거': 'Double-click to edit again · drag to move · remove with the delete tool or Delete key',
  '테스트 항목/설명을 입력하세요 (줄바꿈 가능)': 'Enter a test item / description (line breaks allowed)',
  'IP 구성': 'IP Configuration', '명령 프롬프트': 'Command Prompt', '웹 브라우저': 'Web Browser',
  '서비스': 'Services', '고정': 'Static',
  'IP 주소': 'IP Address', '서브넷 마스크': 'Subnet Mask', '기본 게이트웨이': 'Default Gateway',
  '목적지 IP': 'Destination IP', 'Ping 실행': 'Run Ping',
  'DHCP 서버': 'DHCP Server', '풀 시작 IP': 'Pool Start', '풀 종료 IP': 'Pool End',
  '게이트웨이': 'Gateway', 'DHCP 적용': 'Apply DHCP',
  '웹 서버 (HTTP)': 'Web Server (HTTP)', 'DNS 서버': 'DNS Server', 'NTP 서버': 'NTP Server',
  '레코드 추가': 'Add Record', '서비스 적용': 'Apply Services',
  '서비스 테스트 (신호로 전송됨)': 'Service Tests (sent as signals)',
  'DNS 질의': 'DNS Query', 'TCP 연결': 'TCP Connect', 'NTP 동기화': 'NTP Sync',
  '동기화': 'Sync', '질의': 'Query', '연결': 'Connect', '호스트 IP': 'Host IP',
  '서버 — KS-100 서비스': 'Server — KS-100 Services',
  'PC — 명령 프롬프트 / 웹 브라우저': 'PC — Command Prompt / Web Browser',
  '도움말 · ↑↓ 명령 히스토리': 'for help · ↑↓ command history',
  '명령 프롬프트 — 입력': 'Command Prompt — type',
  '서버 IP (비우면 첫 서버)': 'Server IP (blank = first server)',
  'DNS 서버 IP': 'DNS server IP',
  '예: Server0 또는 web.local': 'e.g. Server0 or web.local',
  'NTP 서버 IP (비우면 첫 NTP 서버)': 'NTP server IP (blank = first NTP server)',
  'DNS 이름 (예: web.local)': 'DNS name (e.g. web.local)',
  '점선 · 꼬임': 'Dashed · twisted', '준비 중': 'Coming soon',
};

const EN_KO = {
  'File': '파일', 'Edit': '편집', 'View': '보기', 'Tools': '도구', 'Help': '도움말',
  'New': '새로 만들기', 'Open': '열기', 'Save': '저장', 'Undo': '실행 취소', 'Delete': '삭제',
  'Select': '선택', 'Move': '이동', 'Ping': '핑', 'Cut': '자르기',
  'Zoom In': '확대', 'Zoom Out': '축소', 'Fit': '맞춤', 'Simulation': '시뮬레이션', 'Tests': '테스트',
  'End Devices': '엔드 디바이스', 'Network Devices': '네트워크 장비', 'Annotation': '주석', 'Connections': '연결',
  'Desktop': '데스크톱', 'Text Note': '텍스트 노트', 'Wireless': '무선',
  'Solid': '실선', 'Dashed': '점선', 'Orange': '주황',
  'Simulation Panel': '시뮬레이션 패널', 'Play': '재생', 'Pause': '일시정지', 'Step': '단계', 'Reset': '리셋',
  'All Signals': '모든 신호',
  'Example Labs': '예제 랩',
  'Dynamic routes with just network commands': 'network 명령만으로 동적 경로 교환',
  'area 0 · includes router-id': 'area 0 · router-id 포함',
  'ip nat inside source list overload lab': 'ip nat inside source list overload 실습',
  '2× KS-3000 · VLAN 10/20 · Gi trunk': 'KS-3000 2대 · VLAN 10/20 · Gi 트렁크',
  'KS-9000 · Inter-VLAN + routed remote network': 'KS-9000 · Inter-VLAN + routed 원격망',
  'Lease via helper-address relay': 'helper-address 릴레이 임대',
  'deny icmp block → remove to recover': 'deny icmp 차단 → 해제 후 복구',
  'Redundant trunks · check blocking port': '이중 트렁크 · blocking 포트 확인',
  'Load example labs': '예제 랩 불러오기',
  'New topology': '새 토폴로지',
  'Open (.json)…': '열기 (.json)…',
  'Save (.kopolio.json)': '저장 (.kopolio.json)',
  'Empty lab (PC–Switch–Router)': '빈 랩 (PC–Switch–Router)',
  'Delete selected': '선택 삭제',
  'Clear topology': '토폴로지 전체 삭제',
  'Zoom in': '확대', 'Zoom out': '축소', 'Fit to screen': '화면에 맞추기',
  'Toggle grid': '그리드 표시/숨기기', 'Snap to grid': '격자 스냅', 'Simulation panel': '시뮬레이션 패널', 'Fullscreen': '전체 화면',
  'Ping tool (click two devices)': 'Ping 도구 (두 디바이스 클릭)',
  'Select tool': '선택 도구', 'Move (pan) tool': '이동(팬) 도구', 'Delete tool': '삭제 도구',
  'NetOS commands / usage': 'NetOS 명령어 / 사용법',
  'About': '이 프로그램에 대해',
  'Topology:': '토폴로지:',
  '· Double-click a device to open settings / CLI': '· 더블클릭 = 디바이스 설정/CLI 열기',
  'Pick a cable, then click two devices in turn. For routers, an interface picker appears.': '케이블을 고른 뒤 디바이스 두 개를 차례로 클릭하세요. 라우터는 연결할 인터페이스를 선택하는 창이 뜹니다.',
  'Notes · test items': '주석 · 테스트 항목',
  'Coming soon': '준비 중',
  'Double-click a router → NetOS CLI': '라우터 더블클릭 → NetOS CLI',
  'Realtime mode': 'Realtime 모드',
  'Select interface': '인터페이스 선택',
  'Cancel': '취소',
  'Edit text note': '텍스트 노트 편집',
  'Test Runner — standard verification scenarios': 'Test Runner — 표준 검증 시나리오',
  'No scenarios run yet. Run them one by one or run all.': '아직 실행된 시나리오가 없습니다. 시나리오를 하나씩 실행하거나 전체를 실행하세요.',
  'Run all': '전체 실행',
  'Save full report JSON': '전체 결과 JSON 저장',
  'Load report JSON': '결과 JSON 불러오기',
  'Close': '닫기',
  'No events yet. Run ping from a PC Command Prompt or a CLI': '아직 이벤트가 없습니다. PC의 Command Prompt나 CLI에서',
  ' to see the packet flow here.': '을 실행하면 이목록에 패킷 흐름이 표시됩니다.',
  'Click an event or press Play — the signal layer, headers (encapsulation) and addresses appear here.': '이벤트를 클릭하거나 재생하면 신호의 계층·헤더(캡슐화)·주소 정보가 여기에 표시됩니다.',
  'Signal classification': '신호 분류',
  'Signal': '신호',
  'Signal (class)': '신호 (분류)',
  'Speed': '속도',
  'Selected: none': '선택: 없음',
  'Double-click a router → NetOS CLI': '라우터 더블클릭 → NetOS CLI',
  'Discarding port (orange) · edge port portfast': 'discarding 포트(주황) · edge port portfast',
  'Empty lab (PC–Switch–Router)': '빈 랩 (PC–Switch–Router)',
  'Click, then click the canvas to place': '클릭 후 캔버스에 배치',
  'Click, then click the canvas to place · double-click to edit': '클릭 후 캔버스에 배치 · 더블클릭 편집',
  'KR-1000 router (NetOS CLI)': 'KR-1000 라우터 (NetOS CLI)',
  'KS-3000 switch (L2)': 'KS-3000 스위치 (L2)',
  'KS-9000 L3 switch (SVI/routed)': 'KS-9000 L3 스위치 (SVI/routed)',
  'Same-type devices': '동일 기종 연결',
  'Router-to-router, etc.': '라우터–라우터 등',
  'Fiber optic': '광케이블',
  'Dashed · twisted': '점선 · 꼬임',
  'Coming soon': '준비 중',
  "Pick a cable, then click two devices in turn — pick each device's port in order.": '케이블을 고른 뒤 디바이스 두 개를 차례로 클릭하세요. 각 장비의 포트를 순서대로 지정합니다.',
  'Two Routers — Static': '라우터 2대 — Static', 'Two Routers — RIP': '라우터 2대 — RIP',
  'Two Routers — OSPF': '라우터 2대 — OSPF', 'Two Routers — EIGRP': '라우터 2대 — EIGRP', 'Two Routers — BGP': '라우터 2대 — BGP',
  'PAT NAT (overload)': 'PAT NAT (오버로드)', 'VLAN / Trunk Lab': 'VLAN / Trunk 랩',
  'L3 Switch (Inter-VLAN) Lab': 'L3 스위치 (Inter-VLAN) 랩', 'DHCP Relay Lab': 'DHCP 릴레이 랩',
  'ACL Lab': 'ACL 랩', 'STP Redundant Lab': 'STP 이중화 랩', 'RSTP Rapid-PVST Lab': 'RSTP Rapid-PVST 랩',
  '● Realtime': '● 실시간', '▶ Simulation': '▶ 시뮬레이션', '▶ Play': '▶ 재생',
  '⏸ Pause': '⏸ 일시정지', '⏭ Step': '⏭ 단계', '↺ Reset': '↺ 리셋',
  'Time': '시간', 'Device': '장비', 'Info': '정보',
  'EVENT LOG': '이벤트 로그', 'SIGNAL INSPECTOR': '신호 인스펙터',
  'Realtime / Simulation mode': '실시간 / 시뮬레이션 모드',
  'Filter by signal classification': '신호 분류별 필터',
  'L1 · Physical/Carrier': 'L1 · 물리/캐리어', 'L2 · Ethernet/ARP': 'L2 · 이더넷/ARP', 'App · DHCP/DNS/HTTP': '앱 · DHCP/DNS/HTTP',
  'ARP only': 'ARP만', 'ICMP only': 'ICMP만', 'TCP only': 'TCP만',
  'L1 Carrier': 'L1 캐리어', 'L2 ARP/Ethernet': 'L2 ARP/이더넷',
  'Server': '서버', 'Router': '라우터', 'L2 Switch': 'L2 스위치', 'L3 Switch': 'L3 스위치',
  'Copper Straight': '구리 직선', 'Copper Cross-over': '구리 크로스오버', 'Fiber': '광섬유',
  'Static Routing': '정적 라우팅', 'VLAN / Trunk': 'VLAN / 트렁크',
  'DHCP Relay': 'DHCP 릴레이', 'STP Redundant': 'STP 이중화',
  'OK': '확인', 'Minimize': '최소화',
  'Double-click to edit again · drag to move · remove with the delete tool or Delete key': '더블클릭으로 다시 편집 · 드래그로 이동 · 삭제 도구나 Delete 키로 제거',
  'Enter a test item / description (line breaks allowed)': '테스트 항목/설명을 입력하세요 (줄바꿈 가능)',
  'IP Configuration': 'IP 구성', 'Command Prompt': '명령 프롬프트', 'Web Browser': '웹 브라우저',
  'Services': '서비스', 'Static': '고정',
  'IP Address': 'IP 주소', 'Subnet Mask': '서브넷 마스크', 'Default Gateway': '기본 게이트웨이',
  'Destination IP': '목적지 IP', 'Run Ping': 'Ping 실행',
  'DHCP Server': 'DHCP 서버', 'Pool Start': '풀 시작 IP', 'Pool End': '풀 종료 IP',
  'Gateway': '게이트웨이', 'Apply DHCP': 'DHCP 적용',
  'Web Server (HTTP)': '웹 서버 (HTTP)', 'DNS Server': 'DNS 서버', 'NTP Server': 'NTP 서버',
  'Add Record': '레코드 추가', 'Apply Services': '서비스 적용',
  'Service Tests (sent as signals)': '서비스 테스트 (신호로 전송됨)',
  'DNS Query': 'DNS 질의', 'TCP Connect': 'TCP 연결', 'NTP Sync': 'NTP 동기화',
  'Sync': '동기화', 'Query': '질의', 'Connect': '연결', 'Host IP': '호스트 IP',
  'Server — KS-100 Services': '서버 — KS-100 서비스',
  'PC — Command Prompt / Web Browser': 'PC — 명령 프롬프트 / 웹 브라우저',
  'for help · ↑↓ command history': '도움말 · ↑↓ 명령 히스토리',
  'Command Prompt — type': '명령 프롬프트 — 입력',
  'Server IP (blank = first server)': '서버 IP (비우면 첫 서버)',
  'DNS server IP': 'DNS 서버 IP',
  'e.g. Server0 or web.local': '예: Server0 또는 web.local',
  'NTP server IP (blank = first NTP server)': 'NTP 서버 IP (비우면 첫 NTP 서버)',
  'DNS name (e.g. web.local)': 'DNS 이름 (예: web.local)',
};

const HTML_I18N = {
  en: {
    palHint: `<b>How to use</b><br>1) Place a device above<br>2) Pick a cable → click two devices to connect<br>3) <b>Double-click a router</b> → type <code style="color:#4338ca;font-weight:700">enable</code> in the CLI<br>4) Double-click a PC → set its IP, then ping from the Command Prompt<br>A <span style="color:#dc2626;font-weight:600">red dashed link</span> means an interface is shut down.`,
  },
  ko: {
    palHint: `<b>사용법</b><br>1) 위에서 디바이스 배치<br>2) 케이블 선택 → 두 디바이스 클릭해 연결<br>3) <b>라우터 더블클릭</b> → CLI에서 <code style="color:#4338ca;font-weight:700">enable</code> 입력<br>4) PC 더블클릭 → IP 설정 후 Command Prompt에서 ping<br>링크가 <span style="color:#dc2626;font-weight:600">빨간 점선</span>이면 인터페이스가 shutdown 상태입니다.`,
  },
};

const DYN = {
  en: {
    hintSelect: 'Double-click a router → CLI · Drag to move · Shift+click / drag box for multi-select · Wheel to zoom · Space+drag to pan',
    hintPan: 'Move tool: drag empty space to pan the canvas',
    hintAdd: 'Click the canvas to place a device (Esc to cancel)',
    hintAddText: 'Click the canvas to place a text note (Esc to cancel)',
    hintConnect: 'Click device 1, pick its port, then click device 2 and pick its port',
    hintDelete: 'Click a device, link or text note to delete it',
    hintPing: 'Click the ping source device, then the destination',
    statusNone: 'Selected: none',
    modeReal: 'Realtime mode',
    modeSim: 'Simulation mode',
    testIdle: 'No scenarios run yet. Run them one by one or run all.',
  },
  ko: {
    hintSelect: '라우터 더블클릭 → CLI · 드래그 이동 · Shift+클릭/드래그 박스로 다중 선택 · 휠 줌 · 스페이스+드래그 팬',
    hintPan: 'Move 도구: 빈 곳을 드래그해 캔버스를 이동합니다',
    hintAdd: '캔버스를 클릭하면 디바이스가 배치됩니다 (Esc 취소)',
    hintAddText: '캔버스를 클릭하면 텍스트 노트가 배치됩니다 (Esc 취소)',
    hintConnect: '장비1 클릭 → 포트 지정 → 장비2 클릭 → 포트 지정',
    hintDelete: '삭제할 디바이스나 링크를 클릭하세요',
    hintPing: 'Ping 시작 디바이스를 클릭하세요 → 다음에 목적지 클릭',
    statusNone: '선택: 없음',
    modeReal: 'Realtime 모드',
    modeSim: 'Simulation 모드',
    testIdle: '아직 실행된 시나리오가 없습니다. 시나리오를 하나씩 실행하거나 전체를 실행하세요.',
  },
};

// 동적 콘텐츠용 언어 선택 (삽입 시점 언어로 고정되지 않게)
const simUI = (en, ko) => (currentLang === 'ko' ? ko : en);
let lastInspectedEv = null;

// 동적으로 삽입된 창/모달 콘텐츠를 현재 언어로 번역 (전환을 기다리지 않음)
function translateSubtree(root) {
  if (!root) return;
  const dict = currentLang === 'ko' ? EN_KO : KO_EN;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode(n) {
      if (!n.nodeValue.trim()) return NodeFilter.FILTER_REJECT;
      const p = n.parentElement;
      if (!p) return NodeFilter.FILTER_REJECT;
      if (p.namespaceURI && p.namespaceURI.includes('svg')) return NodeFilter.FILTER_REJECT;
      if (['SCRIPT', 'STYLE', 'TEXTAREA'].includes(p.tagName)) return NodeFilter.FILTER_REJECT;
      if (p.closest('.term-output, .term-input, .ping-output, #simLog')) return NodeFilter.FILTER_REJECT;
      return NodeFilter.FILTER_ACCEPT;
    },
  });
  const nodes = [];
  while (walker.nextNode()) nodes.push(walker.currentNode);
  for (const n of nodes) {
    const raw = n.nodeValue;
    const key = raw.trim();
    if (dict[key]) n.nodeValue = raw.replace(key, dict[key]);
  }
  root.querySelectorAll?.('[title]').forEach(el => { if (dict[el.title]) el.title = dict[el.title]; });
  root.querySelectorAll?.('[placeholder]').forEach(el => { if (dict[el.placeholder]) el.placeholder = dict[el.placeholder]; });
}

function tDyn(key) {
  return DYN[currentLang]?.[key] || DYN.en[key] || key;
}

function hintForMode(mode) {
  if (mode === 'add' && pendingAddType === 'text') return tDyn('hintAddText');
  const map = { select: 'hintSelect', pan: 'hintPan', add: 'hintAdd', connect: 'hintConnect', delete: 'hintDelete', ping: 'hintPing' };
  return tDyn(map[mode] || 'hintSelect');
}

function applyLanguage(lang) {
  currentLang = lang === 'ko' ? 'ko' : 'en';
  try { localStorage.setItem('kopolio-lang', currentLang); } catch { /* 무시 */ }
  document.documentElement.lang = currentLang;
  const dict = currentLang === 'ko' ? EN_KO : KO_EN;
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, {
    acceptNode(n) {
      if (!n.nodeValue.trim()) return NodeFilter.FILTER_REJECT;
      const p = n.parentElement;
      if (!p) return NodeFilter.FILTER_REJECT;
      if (p.namespaceURI && p.namespaceURI.includes('svg')) return NodeFilter.FILTER_REJECT;
      if (['SCRIPT', 'STYLE', 'TEXTAREA'].includes(p.tagName)) return NodeFilter.FILTER_REJECT;
      if (p.closest('.term-output, .term-input, .ping-output, #simLog')) return NodeFilter.FILTER_REJECT;
      if (p.id === 'topoName') return NodeFilter.FILTER_REJECT;
      return NodeFilter.FILTER_ACCEPT;
    },
  });
  const nodes = [];
  while (walker.nextNode()) nodes.push(walker.currentNode);
  for (const n of nodes) {
    const raw = n.nodeValue;
    const key = raw.trim();
    if (dict[key]) n.nodeValue = raw.replace(key, dict[key]);
  }
  $$('[title]').forEach(el => { if (dict[el.title]) el.title = dict[el.title]; });
  $$('[placeholder]').forEach(el => { if (dict[el.placeholder]) el.placeholder = dict[el.placeholder]; });
  $$('[data-i18n-html]').forEach(el => {
    const html = HTML_I18N[currentLang]?.[el.dataset.i18nHtml];
    if (html) el.innerHTML = html;
  });
  const lbl = $('#langLabel');
  if (lbl) lbl.textContent = currentLang.toUpperCase();
  document.title = currentLang === 'ko' ? 'Kopolio — 네트워크 시뮬레이터' : 'Kopolio — Network Simulator';
  if (typeof updateStatus === 'function') updateStatus();
  const hint = $('#canvasHint');
  if (hint) hint.textContent = hintForMode(toolMode);
  const sm = $('#statusMode');
  if (sm) sm.textContent = simMode ? tDyn('modeSim') : tDyn('modeReal');
  if (typeof renderTestList === 'function' && $('#testModalBg')?.classList.contains('show')) renderTestList();
  // 동적 콘텐츠 실시간 재렌더 (전환만으로 바로 바뀌도록)
  try {
    if (typeof renderEventTable === 'function') renderEventTable();
    if (lastInspectedEv && typeof inspectSignal === 'function') inspectSignal(lastInspectedEv);
    if (typeof rebuildSimLog === 'function') rebuildSimLog();
    if ($('#ifaceModalBg')?.classList.contains('show') && lastIfacePick) renderIfacePicker(lastIfacePick.device, lastIfacePick.step);
  } catch { /* 무시 */ }
}

$('#langToggle')?.addEventListener('click', () => {
  applyLanguage(currentLang === 'ko' ? 'en' : 'ko');
});

const svg = $('#topo');
const viewport = $('#viewport');
const linksLayer = $('#linksLayer');
const devicesLayer = $('#devicesLayer');
const packetLayer = $('#packetLayer');
const textLayer = $('#textLayer');
const canvasWrap = $('#canvasWrap');
const windowsLayer = $('#windowsLayer');

// ---------------- 상태 ----------------
const STORAGE_KEY = 'kopolio-state-v1';
let state;
let loadedFromStorage = false;
try {
  const raw = localStorage.getItem(STORAGE_KEY);
  if (raw) { state = validateState(JSON.parse(raw)); loadedFromStorage = !!state; }
} catch { /* 무시 */ }
if (!state) state = buildStaticLab();

const view = { x: 0, y: 0, k: 1 };
let showGrid = true;
let snapOn = true;
let toolMode = 'select'; // select | pan | add | connect | delete | ping
let pendingAddType = null;
let cableType = 'straight';
let connectPendingId = null;
let connectFirst = null; // {deviceId, ifaceName} — 1단계(장비1+포트) 지정 완료 후 2단계 대기 상태
let pingPendingId = null;
let selected = { deviceId: null, linkId: null };
let multiSelected = new Set(); // Shift+클릭 / 러버밴드 다중 선택 (한 번에 드래그 이동)
let undoStack = [];
let simMode = false; // false=Realtime, true=Simulation
const sessions = new Map(); // routerId -> CLI session
const pcSessions = new Map(); // pcId -> cmd session
let zCounter = 50;
let spaceDown = false;

function autosave() {
  try { localStorage.setItem(STORAGE_KEY, serializeState(state)); } catch { /* 용량 초과 등 무시 */ }
}
function snapshotUndo() {
  undoStack.push(serializeState(state));
  if (undoStack.length > 60) undoStack.shift();
}

// ---------------- 토스트 / 로그 ----------------
let toastTimer = null;
// 영문 모드에서 토스트 메시지를 영어로 변환 (긴 문장부터 순서대로 적용)
const TOAST_EN = [
  ['Static Routing 예제 랩 준비 완료 — PC0 더블클릭 → Command Prompt에서 ping 192.168.2.10', 'Static Routing lab ready — double-click PC0 → Command Prompt → ping 192.168.2.10'],
  ['PAT NAT 랩을 불러왔습니다. PC0에서 PC1로 ping 하면 R1에서 출발지가 공인 IP로 변환됩니다. show ip nat translations 확인', 'PAT NAT lab loaded. Ping PC1 from PC0 and watch R1 translate the source to a public IP. Check show ip nat translations.'],
  ['VLAN/Trunk 랩을 불러왔습니다. 같은 VLAN(PC0↔PC1)은 ping 성공, 다른 VLAN(PC0↔PC2)은 실패합니다. 스위치 더블클릭으로 CLI 확인', 'VLAN/Trunk lab loaded. Same-VLAN ping (PC0↔PC1) succeeds; cross-VLAN (PC0↔PC2) fails. Double-click a switch for its CLI.'],
  ['L3 Switch 랩을 불러왔습니다. PC0↔PC1 Inter-VLAN, PC0→PC2 원격망 ping을 확인하세요.', 'L3 Switch lab loaded. Check inter-VLAN ping (PC0↔PC1) and remote ping (PC0→PC2).'],
  ['DHCP Relay 랩을 불러왔습니다. PC0 Services 탭에서 DHCP로 IP 받기를 실행하세요.', 'DHCP Relay lab loaded. Open PC0 → Services tab → Lease via DHCP.'],
  ['ACL 랩을 불러왔습니다. PC0→PC1 ping이 ACL에 차단되는 것을 확인하세요.', 'ACL lab loaded. PC0→PC1 ping should be blocked by the ACL.'],
  ['STP 이중화 랩을 불러왔습니다. 스위치 CLI show spanning-tree로 blocking 포트를 확인하세요.', 'STP redundant lab loaded. Check the blocking port with show spanning-tree in the switch CLI.'],
  ['RIP 랩을 불러왔습니다. 라우터 CLI에서 show ip route 로 R 경로를 확인하세요.', 'RIP lab loaded. Check the R route with show ip route in the router CLI.'],
  ['OSPF 랩을 불러왔습니다. 라우터 CLI에서 show ip route 로 O 경로를 확인하세요.', 'OSPF lab loaded. Check the O route with show ip route in the router CLI.'],
  ['EIGRP 랩을 불러왔습니다. show ip route 로 D 경로를 확인하세요.', 'EIGRP lab loaded. Check the D route with show ip route.'],
  ['BGP 랩을 불러왔습니다. show ip bgp 로 B 경로를 확인하세요.', 'BGP lab loaded. Check the B route with show ip bgp.'],
  ['Static Routing 랩을 불러왔습니다. PC0에서 PC1로 ping 해보세요.', 'Static Routing lab loaded. Try pinging PC1 from PC0.'],
  ['빈 랩(PC–Switch–Router)을 불러왔습니다.', 'Empty lab (PC–Switch–Router) loaded.'],
  ['빈 랩을 불러왔습니다.', 'Empty lab loaded.'],
  [' 랩을 불러왔습니다.', ' lab loaded.'],
  ['열기에 실패했습니다. Kopolio에서 저장한 .kopolio.json 파일이 맞는지 확인하세요.', 'Failed to open. Make sure it is a .kopolio.json file saved by Kopolio.'],
  ['테스트 결과 JSON을 불러오지 못했습니다. Kopolio 테스트 러너에서 저장한 파일인지 확인하세요.', 'Failed to load the test report JSON. Make sure it was saved by the Kopolio Test Runner.'],
  ['Simulation 모드 — ping 실행 시 이벤트 목록이 생성되고 Play로 재생합니다.', 'Simulation mode — pings create an event list you can replay with Play.'],
  ['Realtime 모드 — ping이 즉시 애니메이션됩니다.', 'Realtime mode — pings animate instantly.'],
  ['Simulation 모드: Play 버튼이나 Step으로 신호 흐름을 재생하세요.', 'Simulation mode: press Play or Step to replay the signal flow.'],
  [' 배치 완료 — 더블클릭해 설정/CLI 열기', ' placed — double-click to open settings/CLI'],
  [': 사용 가능한 인터페이스가 없습니다 (전부 연결됨)', ': no free interface (all in use)'],
  [': 목적지 IP가 설정되지 않았습니다. 더블클릭해 IP를 먼저 설정하세요.', ': destination IP is not configured. Double-click it to set an IP first.'],
  ['연결이 취소되었습니다.', 'Connection cancelled.'],
  ['DHCP 풀 설정(IP/마스크)이 유효하지 않습니다.', 'Invalid DHCP pool configuration (IP/mask).'],
  ['DHCP 서버 설정을 적용했습니다.', 'DHCP server settings applied.'],
  ['DHCP 임대 완료: ', 'DHCP lease complete: '],
  ['DHCP 실패: ', 'DHCP failed: '],
  ['유효하지 않은 IP 주소: ', 'Invalid IP address: '],
  ['유효하지 않은 서브넷 마스크: ', 'Invalid subnet mask: '],
  ['유효하지 않은 게이트웨이: ', 'Invalid gateway: '],
  [' IP 설정 적용됨', ' IP configuration applied'],
  [' 실행 취소할 작업이 없습니다.', 'Nothing to undo.'],
  ['실행 취소할 작업이 없습니다.', 'Nothing to undo.'],
  ['실행 취소됨', 'Undone'],
  ['삭제할 항목을 먼저 선택하세요.', 'Select an item to delete first.'],
  ['토폴로지 파일을 저장했습니다.', 'Topology file saved.'],
  ['토폴로지를 비웠습니다.', 'Topology cleared.'],
  ['텍스트 노트 삭제됨', 'Text note deleted'],
  ['텍스트 노트 저장됨', 'Text note saved'],
  ['링크 삭제됨', 'Link deleted'],
  [' 삭제됨', ' deleted'],
  ['그리드 켜짐', 'Grid on'],
  ['그리드 꺼짐', 'Grid off'],
  ['격자 스냅 켜짐', 'Grid snap on'],
  ['격자 스냅 꺼짐', 'Grid snap off'],
  [' 배치 모드 — 캔버스를 클릭하세요', ' placement mode — click the canvas'],
  [' 선택 — 연결할 디바이스 두 개를 차례로 클릭하세요', ' selected — click the two devices to connect'],
  ['테스트 결과 JSON을 저장했습니다.', 'Test report JSON saved.'],
  ['결과 불러오기 완료: ', 'Loaded report: '],
  ['이전에 작업하던 토폴로지를 불러왔습니다.', 'Loaded your previous topology.'],
  ['배치 완료 — 더블클릭해 설정/CLI 열기', 'placed — double-click to open settings/CLI'],
  ['목적지 IP가 설정되지 않았습니다. 더블클릭해 IP를 먼저 설정하세요.', 'destination IP is not configured. Double-click it to set an IP first.'],
  ['텍스트 노트가 생성됨', 'Text note created'],
];
function toast(msg, type = '') {
  const el = $('#toast');
  let text = String(msg);
  if (currentLang === 'en') {
    for (const [ko, en] of TOAST_EN) {
      if (text.includes(ko)) text = text.split(ko).join(en);
    }
  }
  el.textContent = text;
  el.className = `show ${type}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.className = ''; }, 3200);
}

function logSim(text, cls = '') {
  const log = $('#simLog');
  if (!log) return;
  const div = document.createElement('div');
  if (cls) div.className = cls;
  div.textContent = text;
  log.appendChild(div);
  log.scrollTop = log.scrollHeight;
}

// ---------------- 좌표 / 뷰 ----------------
function svgPoint(clientX, clientY) {
  const rect = svg.getBoundingClientRect();
  return {
    x: (clientX - rect.left - view.x) / view.k,
    y: (clientY - rect.top - view.y) / view.k,
  };
}
function snapVal(v) { return snapOn ? Math.round(v / SNAP) * SNAP : v; }

function applyView() {
  viewport.setAttribute('transform', `translate(${view.x} ${view.y}) scale(${view.k})`);
  $('#zoomLevel').textContent = `${Math.round(view.k * 100)}%`;
  $('#gridRect').style.display = showGrid ? '' : 'none';
}

function zoomAt(clientX, clientY, factor) {
  const rect = svg.getBoundingClientRect();
  const cx = clientX - rect.left, cy = clientY - rect.top;
  const wx = (cx - view.x) / view.k, wy = (cy - view.y) / view.k;
  view.k = Math.min(2.6, Math.max(0.3, view.k * factor));
  view.x = cx - wx * view.k;
  view.y = cy - wy * view.k;
  applyView();
}

function zoomCenter(factor) {
  const rect = svg.getBoundingClientRect();
  zoomAt(rect.left + rect.width / 2, rect.top + rect.height / 2, factor);
}

function fitView() {
  if (!state.devices.length) { view.x = 0; view.y = 0; view.k = 1; applyView(); return; }
  const pad = 110;
  const xs = [...state.devices.map(d => d.x), ...(state.texts || []).map(t => t.x)], ys = [...state.devices.map(d => d.y), ...(state.texts || []).map(t => t.y)];
  const minX = Math.min(...xs) - pad, maxX = Math.max(...xs) + pad;
  const minY = Math.min(...ys) - pad, maxY = Math.max(...ys) + pad;
  const w = canvasWrap.clientWidth || 800, h = canvasWrap.clientHeight || 600;
  const k = Math.min(1.4, Math.max(0.3, Math.min(w / (maxX - minX), h / (maxY - minY))));
  view.k = k;
  view.x = (w - (maxX - minX) * k) / 2 - minX * k;
  view.y = (h - (maxY - minY) * k) / 2 - minY * k;
  applyView();
}

// ---------------- SVG 렌더링 ----------------
function ifaceShort(device, ifaceName) {
  if (!device) return ifaceName;
  if (device.type === 'router') return getInterface(device, ifaceName)?.short || ifaceName;
  if (device.type === 'switch' || device.type === 'l3switch') {
    const p = getSwitchPort(device, ifaceName);
    if (p?.short) return p.short;
    return String(ifaceName).replace('FastEthernet', 'Fa').replace('GigabitEthernet', 'Gi');
  }
  return 'Fa0'; // PC / Server 단일 포트
}

function unitVec(a, b) {
  const dx = b.x - a.x, dy = b.y - a.y;
  const len = Math.hypot(dx, dy) || 1;
  return { x: dx / len, y: dy / len };
}

const DEVICE_RADII = {
  router: [48, 30], switch: [48, 24], l3switch: [48, 31], pc: [38, 34], server: [36, 36],
};
function boundaryPoint(dev, u) {
  const [rx, ry] = DEVICE_RADII[dev.type] || [42, 30];
  const r = (rx * ry) / Math.hypot(ry * u.x, rx * u.y);
  return { x: dev.x + u.x * (r + 7), y: dev.y + u.y * (r + 7) };
}

// 링크의 실제 표시 끝점 (병렬 오프셋 포함). 패킷 애니메이션도 이 경로를 따른다.
function linkEndpoints(link) {
  const a = getDevice(state, link.a.deviceId);
  const b = getDevice(state, link.b.deviceId);
  if (!a || !b) return null;
  const u = unitVec(a, b);
  const perp = { x: -u.y, y: u.x };
  const off = parallelLinkOffset(state, link);
  const pa = boundaryPoint(a, u);
  const pb = boundaryPoint(b, { x: -u.x, y: -u.y });
  return {
    a, b, u, perp, off,
    ax: pa.x + perp.x * off, ay: pa.y + perp.y * off,
    bx: pb.x + perp.x * off, by: pb.y + perp.y * off,
  };
}
function findLinkBetween(fromId, toId, fromIface) {
  return state.links.find(l =>
    (l.a.deviceId === fromId && l.b.deviceId === toId && (!fromIface || l.a.ifaceName === fromIface)) ||
    (l.b.deviceId === fromId && l.a.deviceId === toId && (!fromIface || l.b.ifaceName === fromIface)) ||
    ((l.a.deviceId === fromId && l.b.deviceId === toId) || (l.b.deviceId === fromId && l.a.deviceId === toId)));
}

// ---------------- 상시 제어 트래픽 (OSPF/EIGRP/BGP/RIP Hello·Keepalive, STP BPDU) ----------------
// 장비끼리 주고받는 패킷은 ping 재생과 무관하게 계속 흘러야 한다.
const AMBIENT_PROTO = {
  ospf: { label: 'OSPF', color: '#7c3aed', interval: 4200 },
  eigrp: { label: 'EIGRP', color: '#db2777', interval: 4200 },
  bgp: { label: 'BGP', color: '#2563eb', interval: 6000 },
  rip: { label: 'RIP', color: '#0891b2', interval: 5500 },
  stp: { label: 'STP', color: '#d97706', interval: 3800 },
};

function ambientEndpointIp(dev, ifaceName) {
  if (!dev) return null;
  if (dev.type === 'router') {
    const i = getInterface(dev, ifaceName);
    return i && !i.shutdown && i.ip ? { ip: i.ip, mask: i.mask, name: i.name } : null;
  }
  if (dev.type === 'l3switch') {
    const port = getSwitchPort(dev, ifaceName);
    if (!port || port.shutdown) return null;
    if (port.routedPort) return port.ip ? { ip: port.ip, mask: port.mask, name: port.name } : null;
    const vlan = port.mode === 'trunk' ? Number(port.nativeVlan || 1) : Number(port.accessVlan || 1);
    const svi = (dev.svis || []).find(s => s.vlan === vlan);
    return svi && !svi.shutdown && svi.ip ? { ip: svi.ip, mask: svi.mask, name: `Vlan${vlan}` } : null;
  }
  return null;
}

function computeAmbientPairs() {
  const pairs = [];
  const seen = new Set();
  const push = (proto, aId, bId, aIface, bIface) => {
    if (!aId || !bId || aId === bId) return;
    const key = `${proto}|${aId}>${bId}|${aIface}|${bIface}`;
    const rev = `${proto}|${bId}>${aId}|${bIface}|${aIface}`;
    if (seen.has(key) || seen.has(rev)) return;
    seen.add(key);
    pairs.push({ proto, aId, bId, aIface, bIface });
  };
  try {
    const cap = captureNeighborState(state);
    for (const kind of ['ospf', 'eigrp', 'bgp']) {
      for (const adj of cap[kind].values()) push(kind, adj.aId, adj.bId, adj.aIface, adj.bIface);
    }
  } catch { /* 무시 */ }
  const isL3Node = (d) => d && (d.type === 'router' || d.type === 'l3switch');
  const isSwNode = (d) => d && (d.type === 'switch' || d.type === 'l3switch');
  for (const link of state.links) {
    if (!linkStatus(state, link).up) continue;
    const a = getDevice(state, link.a.deviceId);
    const b = getDevice(state, link.b.deviceId);
    if (!a || !b) continue;
    // RIP: 양쪽 모두 RIP 활성 + network 선언 + 동일 서브넷 + passive 아님
    if (isL3Node(a) && isL3Node(b) && a.rip?.enabled && b.rip?.enabled) {
      const ea = ambientEndpointIp(a, link.a.ifaceName);
      const eb = ambientEndpointIp(b, link.b.ifaceName);
      const passive = (d, ep, ifaceFull) => (d.rip.passiveInterfaces || []).some(p => p === ep.name || p === ifaceFull);
      const adv = (d, ep) => (d.rip.networks || []).some(n => ipInWildcard(ep.ip, n.network || n, n.wildcard || '0.0.0.255'));
      if (ea && eb && sameSubnet(ea.ip, ea.mask, eb.ip) && adv(a, ea) && adv(b, eb)
        && !passive(a, ea, link.a.ifaceName) && !passive(b, eb, link.b.ifaceName)) {
        push('rip', a.id, b.id, link.a.ifaceName, link.b.ifaceName);
      }
    }
    // STP BPDU: 스위치 ↔ 스위치(L2/L3) 링크
    if (isSwNode(a) && isSwNode(b)) push('stp', a.id, b.id, link.a.ifaceName, link.b.ifaceName);
  }
  return pairs;
}

let ambientLayerEl = null;
const ambientPackets = []; // {proto,fromId,toId,start,dur,el}
const ambientLastSpawn = new Map();
let ambientPairsCache = [];
let ambientPairsAt = 0;
let ambientStarted = false;

function ensureAmbientLayer() {
  if (ambientLayerEl && ambientLayerEl.isConnected) return ambientLayerEl;
  ambientLayerEl = document.createElementNS('http://www.w3.org/2000/svg', 'g');
  ambientLayerEl.setAttribute('id', 'ambientLayer');
  ambientLayerEl.setAttribute('pointer-events', 'none');
  packetLayer.insertBefore(ambientLayerEl, packetLayer.firstChild);
  return ambientLayerEl;
}

function spawnAmbientPacket(pair, reverse, now) {
  const style = AMBIENT_PROTO[pair.proto];
  if (!style) return;
  const fromId = reverse ? pair.bId : pair.aId;
  const toId = reverse ? pair.aId : pair.bId;
  const g = document.createElementNS('http://www.w3.org/2000/svg', 'g');
  g.setAttribute('class', 'amb-pkt');
  g.innerHTML =
    `<g class="amb-inner">` +
    `<rect x="-10" y="-7" width="20" height="14" rx="2" fill="#ffffff" stroke="${style.color}" stroke-width="1.4"/>` +
    `<path d="M -10 -7 L 0 0 L 10 -7" fill="none" stroke="${style.color}" stroke-width="1.4"/>` +
    `<rect x="-10" y="2.5" width="20" height="2.5" fill="${style.color}" opacity="0.55"/>` +
    `<text x="0" y="16" text-anchor="middle" font-size="6.5" font-weight="800" fill="${style.color}">${style.label}</text>` +
    `</g>`;
  ensureAmbientLayer().appendChild(g);
  ambientPackets.push({ proto: pair.proto, fromId, toId, fromIface: reverse ? pair.bIface : pair.aIface, start: now, dur: 1150, el: g });
}

function ambientTick(now) {
  requestAnimationFrame(ambientTick);
  if (now - ambientPairsAt > 1000) {
    ambientPairsAt = now;
    try { ambientPairsCache = computeAmbientPairs(); } catch { ambientPairsCache = []; }
  }
  const layer = ensureAmbientLayer();
  ambientPairsCache.forEach((pair, idx) => {
    const style = AMBIENT_PROTO[pair.proto];
    if (!style) return;
    const interval = style.interval / Math.max(0.4, sim.speed || 1);
    for (const reverse of [false, true]) {
      const key = `${pair.proto}|${pair.aId}|${pair.bId}|${pair.aIface}|${pair.bIface}|${reverse ? 1 : 0}`;
      const last = ambientLastSpawn.get(key);
      if (last === undefined) {
        // 첫 스폰은 쌍마다 시차를 줘서 한꺼번에 몰리지 않게
        ambientLastSpawn.set(key, now - interval + ((idx * 700 + (reverse ? 350 : 0)) % interval));
      } else if (now - last >= interval) {
        ambientLastSpawn.set(key, now);
        spawnAmbientPacket(pair, reverse, now);
      }
    }
  });
  for (let i = ambientPackets.length - 1; i >= 0; i--) {
    const pkt = ambientPackets[i];
    const from = getDevice(state, pkt.fromId);
    const to = getDevice(state, pkt.toId);
    const p = (now - pkt.start) / pkt.dur;
    if (!from || !to || p >= 1) {
      pkt.el.remove();
      ambientPackets.splice(i, 1);
      continue;
    }
    const link = findLinkBetween(pkt.fromId, pkt.toId, pkt.fromIface);
    const ep = link ? linkEndpoints(link) : null;
    let x1, y1, x2, y2;
    if (ep) {
      const forward = ep.a.id === pkt.fromId;
      x1 = forward ? ep.ax : ep.bx; y1 = forward ? ep.ay : ep.by;
      x2 = forward ? ep.bx : ep.ax; y2 = forward ? ep.by : ep.ay;
    } else {
      const u = unitVec(from, to);
      const pa = boundaryPoint(from, u);
      const pb = boundaryPoint(to, { x: -u.x, y: -u.y });
      x1 = pa.x; y1 = pa.y; x2 = pb.x; y2 = pb.y;
    }
    const x = x1 + (x2 - x1) * p;
    const y = y1 + (y2 - y1) * p;
    pkt.el.setAttribute('transform', `translate(${x.toFixed(1)} ${y.toFixed(1)})`);
  }
  void layer;
}

function startAmbientLoop() {
  if (ambientStarted) return;
  ambientStarted = true;
  requestAnimationFrame(ambientTick);
}

function renderLinks() {
  const stpCache = new Map();
  const stpOf = (dev, ifaceName) => {
    if (!dev || (dev.type !== 'switch' && dev.type !== 'l3switch')) return null;
    if (!stpCache.has(dev.id)) {
      try { stpCache.set(dev.id, computeStpState(state, dev)); } catch { stpCache.set(dev.id, new Map()); }
    }
    return stpCache.get(dev.id)?.get(ifaceName) || null;
  };
  linksLayer.innerHTML = state.links.map(link => {
    const a = getDevice(state, link.a.deviceId);
    const b = getDevice(state, link.b.deviceId);
    if (!a || !b) return '';
    const st = linkStatus(state, link);
    const cls = st.up ? `link-line up-${link.cable}` : 'link-line down';
    const active = sim.activeLinkId === link.id ? ' active-sim' : '';
    const u = unitVec(a, b);
    const perp = { x: -u.y, y: u.x };
    // 병렬 링크(LACP 등)는 생성 순서대로 수직 방향으로 순차 벌림
    const off = parallelLinkOffset(state, link);
    const pa0 = boundaryPoint(a, u);
    const pb0 = boundaryPoint(b, { x: -u.x, y: -u.y });
    const ax = pa0.x + perp.x * off, ay = pa0.y + perp.y * off;
    const bx = pb0.x + perp.x * off, by = pb0.y + perp.y * off;
    const aLx = ax + u.x * 14 + perp.x * 12, aLy = ay + u.y * 14 + perp.y * 12;
    const bLx = bx - u.x * 14 + perp.x * 12, bLy = by - u.y * 14 + perp.y * 12;
    const blockA = st.up && stpOf(a, link.a.ifaceName) === 'blocking';
    const blockB = st.up && stpOf(b, link.b.ifaceName) === 'blocking';
    const epClsA = !st.up ? 'link-endpoint down' : (blockA ? 'link-endpoint stp' : 'link-endpoint');
    const epClsB = !st.up ? 'link-endpoint down' : (blockB ? 'link-endpoint stp' : 'link-endpoint');
    const labelA = (a.type === 'router' || a.type === 'l3switch' || a.type === 'switch') ? `<text class="iface-label" x="${aLx}" y="${aLy}" text-anchor="middle">${esc(ifaceShort(a, link.a.ifaceName))}</text>` : '';
    const labelB = (b.type === 'router' || b.type === 'l3switch' || b.type === 'switch') ? `<text class="iface-label" x="${bLx}" y="${bLy}" text-anchor="middle">${esc(ifaceShort(b, link.b.ifaceName))}</text>` : '';
    const mx = (ax + bx) / 2, my = (ay + by) / 2;
    let segments;
    if (blockA && blockB) {
      segments = `<line class="link-line stp-block${active}" x1="${ax}" y1="${ay}" x2="${bx}" y2="${by}" pointer-events="none"/>`;
    } else if (blockA) {
      segments = `<line class="${cls}${active}" x1="${mx}" y1="${my}" x2="${bx}" y2="${by}" pointer-events="none"/>` +
        `<line class="link-line stp-block${active}" x1="${ax}" y1="${ay}" x2="${mx}" y2="${my}" pointer-events="none"/>`;
    } else if (blockB) {
      segments = `<line class="${cls}${active}" x1="${ax}" y1="${ay}" x2="${mx}" y2="${my}" pointer-events="none"/>` +
        `<line class="link-line stp-block${active}" x1="${mx}" y1="${my}" x2="${bx}" y2="${by}" pointer-events="none"/>`;
    } else {
      segments = `<line class="${cls}${active}" x1="${ax}" y1="${ay}" x2="${bx}" y2="${by}" pointer-events="none"/>`;
    }
    return `<g data-link-id="${link.id}">` +
      `<line class="link-hit" x1="${ax}" y1="${ay}" x2="${bx}" y2="${by}"/>` +
      segments +
      `<rect class="${epClsA}" x="${ax - 4}" y="${ay - 4}" width="8" height="8" pointer-events="none"/>` +
      `<rect class="${epClsB}" x="${bx - 4}" y="${by - 4}" width="8" height="8" pointer-events="none"/>` +
      labelA + labelB +
      `</g>`;
  }).join('');
}

function deviceIconSVG(device) {
  // 장비 앞면 실루엣(3D 섀시 + 포트/벤트/LED)을 현대식 벡터로 재해석한 아이콘
  if (device.type === 'router') {
    return `<polygon points="-36,-12 -26,-24 50,-24 40,-12" fill="#d7dee8" stroke="#8494ab" stroke-width="1.2" stroke-linejoin="round"/>` +
      `<polygon points="40,-12 50,-24 50,12 40,24" fill="#a8b6c6" stroke="#8494ab" stroke-width="1.2" stroke-linejoin="round"/>` +
      `<rect x="-38" y="-12" width="78" height="36" rx="3" fill="#eef2f6" stroke="#6b7c93" stroke-width="1.6"/>` +
      `<line x1="-38" y1="-4" x2="40" y2="-4" stroke="#c3cedb" stroke-width="1.5"/>` +
      `<g stroke="#94a3b8" stroke-width="2" stroke-linecap="round"><line x1="-32" y1="1" x2="-18" y2="1"/><line x1="-32" y1="6" x2="-18" y2="6"/><line x1="-32" y1="11" x2="-18" y2="11"/><line x1="-32" y1="16" x2="-18" y2="16"/></g>` +
      `<g stroke="#0e9594" stroke-width="2.6" stroke-linecap="round"><line x1="2" y1="6" x2="2" y2="-1"/><line x1="2" y1="6" x2="2" y2="13"/><line x1="2" y1="6" x2="-5" y2="6"/><line x1="2" y1="6" x2="9" y2="6"/></g>` +
      `<polygon points="2,-7 -1.8,-1.2 5.8,-1.2" fill="#0e9594"/><polygon points="2,19 -1.8,13.2 5.8,13.2" fill="#0e9594"/>` +
      `<polygon points="-11,6 -5.2,2.2 -5.2,9.8" fill="#0e9594"/><polygon points="15,6 9.2,2.2 9.2,9.8" fill="#0e9594"/>` +
      `<circle cx="2" cy="6" r="2.7" fill="#0e9594" stroke="#ffffff" stroke-width="1.2"/>` +
      `<rect x="19" y="11" width="6" height="9" rx="1" fill="#263241"/><rect x="27" y="11" width="6" height="9" rx="1" fill="#263241"/><rect x="35" y="11" width="6" height="9" rx="1" fill="#263241"/>` +
      `<circle cx="22" cy="5" r="1.9" fill="#22c55e"/><circle cx="30" cy="5" r="1.9" fill="#22c55e"/><circle cx="38" cy="5" r="1.9" fill="#94a3b8"/>`;
  }
  if (device.type === 'l3switch') {
    const l3ports = Array.from({ length: 8 }, (_, i) => {
      const x = -31.5 + i * 9;
      return `<rect x="${x}" y="14" width="6.5" height="8" rx="1" fill="#263241"/><rect x="${x + 1.4}" y="15.5" width="3.7" height="2.8" rx=".6" fill="#7dd3fc" opacity=".85"/><circle cx="${x + 3.25}" cy="11" r="1.6" fill="${i % 3 === 2 ? '#94a3b8' : '#22c55e'}"/>`;
    }).join('');
    return `<polygon points="-40,-14 -31,-25 49,-25 40,-14" fill="#d7dee8" stroke="#8494ab" stroke-width="1.2" stroke-linejoin="round"/>` +
      `<polygon points="40,-14 49,-25 49,13 40,24" fill="#a8b6c6" stroke="#8494ab" stroke-width="1.2" stroke-linejoin="round"/>` +
      `<rect x="-42" y="-14" width="82" height="38" rx="3" fill="#eef2f6" stroke="#6b7c93" stroke-width="1.6"/>` +
      `<g stroke="#0e9594" stroke-width="2.5" stroke-linecap="round"><line x1="0" y1="-2" x2="0" y2="-8"/><line x1="0" y1="-2" x2="0" y2="7"/><line x1="0" y1="-2" x2="-10" y2="-2"/><line x1="0" y1="-2" x2="10" y2="-2"/></g>` +
      `<polygon points="0,-14 -3.8,-8.2 3.8,-8.2" fill="#0e9594"/><polygon points="0,13 -3.8,7.2 3.8,7.2" fill="#0e9594"/>` +
      `<polygon points="-16,-2 -10.2,-5.8 -10.2,1.8" fill="#0e9594"/><polygon points="16,-2 10.2,-5.8 10.2,1.8" fill="#0e9594"/>` +
      `<circle cx="0" cy="-2" r="2.8" fill="#0e9594" stroke="#ffffff" stroke-width="1.2"/>` +
      l3ports;
  }
  if (device.type === 'switch') {
    const ports = Array.from({ length: 8 }, (_, i) => {
      const x = -36 + i * 10;
      return `<rect x="${x}" y="8" width="7" height="9" rx="1" fill="#263241"/><rect x="${x + 1.5}" y="9.5" width="4" height="3" rx=".6" fill="#7dd3fc" opacity=".85"/><circle cx="${x + 3.5}" cy="4.5" r="1.6" fill="${i % 3 === 2 ? '#94a3b8' : '#22c55e'}"/>`;
    }).join('');
    return `<polygon points="-40,-10 -31,-21 49,-21 40,-10" fill="#d7dee8" stroke="#8494ab" stroke-width="1.2" stroke-linejoin="round"/>` +
      `<polygon points="40,-10 49,-21 49,7 40,18" fill="#a8b6c6" stroke="#8494ab" stroke-width="1.2" stroke-linejoin="round"/>` +
      `<rect x="-42" y="-10" width="82" height="28" rx="3" fill="#edf1f6" stroke="#6b7c93" stroke-width="1.6"/>` +
      `<line x1="-25" y1="-5" x2="25" y2="-5" stroke="#f97316" stroke-width="2.4" stroke-linecap="round" marker-end="url(#arrowOrange)"/>` +
      `<line x1="25" y1="1" x2="-25" y2="1" stroke="#0e9594" stroke-width="2.4" stroke-linecap="round" marker-end="url(#arrowTeal)"/>` +
      ports;
  }
  if (device.type === 'server') {
    const bays = [-18, -7, 4, 15].map((y, i) => {
      const colors = ['#22c55e', '#22c55e', '#facc15', '#38bdf8'];
      return `<rect x="-24" y="${y}" width="48" height="8" rx="2" fill="#cbd5e1" stroke="#94a3b8" stroke-width=".8"/>` +
        `<circle cx="-18" cy="${y + 4}" r="2" fill="${colors[i]}"/>` +
        `<g stroke="#64748b" stroke-width="1.6" stroke-linecap="round"><line x1="-11" y1="${y + 4}" x2="4" y2="${y + 4}"/><line x1="9" y1="${y + 4}" x2="18" y2="${y + 4}"/></g>`;
    }).join('');
    return `<polygon points="-30,-24 -22,-33 38,-33 30,-24" fill="#c3cedb" stroke="#8494ab" stroke-width="1.2" stroke-linejoin="round"/>` +
      `<polygon points="30,-24 38,-33 38,23 30,32" fill="#9fb0c3" stroke="#8494ab" stroke-width="1.2" stroke-linejoin="round"/>` +
      `<rect x="-32" y="-24" width="62" height="56" rx="3" fill="#e3e9f1" stroke="#6b7c93" stroke-width="1.6"/>` +
      bays +
      `<circle cx="22" cy="28" r="2.4" fill="none" stroke="#64748b" stroke-width="1.6"/>`;
  }
  // PC: 모니터 + 스탠드 + 키보드
  return `<rect x="-37" y="-29" width="74" height="45" rx="5" fill="#334155" stroke="#1e293b" stroke-width="1.5"/>` +
    `<rect x="-31" y="-23" width="62" height="33" rx="2" fill="url(#gradScreen)"/>` +
    `<rect x="-31" y="-23" width="62" height="6" rx="2" fill="#ffffff" opacity="0.35"/>` +
    `<g fill="#ffffff" opacity="0.85"><rect x="-25" y="-11" width="30" height="3.5" rx="1.75"/><rect x="-25" y="-4" width="22" height="3.5" rx="1.75"/><rect x="-25" y="3" width="26" height="3.5" rx="1.75"/></g>` +
    `<circle cx="32" cy="13.5" r="1.7" fill="#22d3ee"/>` +
    `<rect x="-4" y="16" width="8" height="7" fill="#475569"/>` +
    `<path d="M -15 23 L 15 23 L 19 28 L -19 28 Z" fill="#64748b"/>` +
    `<polygon points="-26,28 26,28 30,37 -30,37" fill="#cbd5e1" stroke="#94a3b8" stroke-width="1.2" stroke-linejoin="round"/>` +
    `<g fill="#94a3b8"><rect x="-20" y="31" width="5" height="2.4" rx="1"/><rect x="-12" y="31" width="5" height="2.4" rx="1"/><rect x="-4" y="31" width="5" height="2.4" rx="1"/><rect x="4" y="31" width="5" height="2.4" rx="1"/><rect x="12" y="31" width="5" height="2.4" rx="1"/></g>`;
}

// 장비별 아이콘 실제 경계에 맞춘 선택 테두리 (아이콘 중심과 테두리 중심 일치)
const HALO_RECTS = {
  router: { x: -46, y: -32, w: 104, h: 64 },
  switch: { x: -50, y: -29, w: 107, h: 55 },
  l3switch: { x: -50, y: -33, w: 107, h: 65 },
  server: { x: -40, y: -41, w: 86, h: 81 },
  pc: { x: -45, y: -37, w: 90, h: 82 },
  default: { x: -48, y: -40, w: 96, h: 82 },
};

function renderDevices() {
  devicesLayer.innerHTML = state.devices.map(d => {
    const links = linksOfDevice(state, d.id);
    const anyDown = links.some(l => !linkStatus(state, l).up);
    const cls = ['device-group'];
    if (selected.deviceId === d.id || multiSelected.has(d.id)) cls.push('selected');
    if (connectPendingId === d.id || pingPendingId === d.id) cls.push('connect-pending');
    const badge = anyDown
      ? `<polygon points="30,-38 44,-14 16,-14" fill="#e11d48" stroke="#fff" stroke-width="1.5" pointer-events="none"/><text x="30" y="-19" text-anchor="middle" font-size="13" font-weight="900" fill="#fff" pointer-events="none">!</text>`
      : '';
    const ip = primaryIP(d);
    const ipText = ip ? `<text class="iface-label" x="0" y="60" text-anchor="middle" font-weight="400">${esc(ip)}</text>` : '';
    const halo = HALO_RECTS[d.type] || HALO_RECTS.default;
    const sub = `${esc(d.label)}`;
    return `<g class="${cls.join(' ')}" data-device-id="${d.id}" transform="translate(${d.x} ${d.y})">` +
      `<rect class="device-halo" x="${halo.x}" y="${halo.y}" width="${halo.w}" height="${halo.h}" rx="12"/>` +
      deviceIconSVG(d) + badge +
      `<text class="device-label" x="0" y="46" text-anchor="middle">${sub}</text>` + ipText +
      `</g>`;
  }).join('');
}

function updateStatus() {
  const en = currentLang === 'en';
  $('#topoName').textContent = state.name || 'Untitled';
  const upCount = state.links.filter(l => linkStatus(state, l).up).length;
  $('#statusCounts').textContent = en
    ? `Devices ${state.devices.length} · Links ${state.links.length} (up ${upCount} / down ${state.links.length - upCount})`
    : `디바이스 ${state.devices.length} · 링크 ${state.links.length} (업 ${upCount} / 다운 ${state.links.length - upCount})`;
  let selText = tDyn('statusNone');
  if (selected.deviceId) {
    const d = getDevice(state, selected.deviceId);
    if (d) {
      const ip = primaryIP(d);
      selText = `${en ? 'Selected: ' : '선택: '}${d.label} (${d.hostname || d.model})${ip ? ` · ${ip}` : ''}${multiSelected.size > 1 ? (en ? ` · +${multiSelected.size - 1} more` : ` · 외 ${multiSelected.size - 1}개`) : ''}`;
    }
  } else if (selected.textId) {
    const t = getTextNote(state, selected.textId);
    if (t) selText = `${en ? 'Selected: text note' : '선택: 텍스트 노트'} "${String(t.text).split('\n')[0].slice(0, 28)}"`;
  } else if (selected.linkId) {
    const l = state.links.find(x => x.id === selected.linkId);
    if (l) {
      const a = getDevice(state, l.a.deviceId), b = getDevice(state, l.b.deviceId);
      selText = `${en ? 'Selected link' : '선택 링크'}: ${a?.label}(${ifaceShort(a, l.a.ifaceName)}) — ${b?.label}(${ifaceShort(b, l.b.ifaceName)}) · ${linkStatus(state, l).up ? 'UP' : 'DOWN'}`;
    }
  }
  $('#statusSel').textContent = selText;
}

function renderTexts() {
  if (!textLayer) return;
  textLayer.innerHTML = (state.texts || []).map(t => {
    const lines = String(t.text || '').split('\n');
    const w = Math.max(130, ...lines.map(l => l.length * 7.3 + 30));
    const h = lines.length * 19 + 32;
    const sel = selected.textId === t.id;
    const tspans = lines.map((l, i) => `<tspan x="${-w / 2 + 15}" dy="${i === 0 ? 0 : 19}">${esc(l || ' ')}</tspan>`).join('');
    return `<g class="text-note${sel ? ' selected' : ''}" data-text-id="${t.id}" transform="translate(${t.x} ${t.y})">` +
      `<rect class="text-note-bg" x="${-w / 2}" y="${-h / 2}" width="${w}" height="${h}" rx="11"/>` +
      `<circle cx="${-w / 2 + 13}" cy="${-h / 2 + 11}" r="3" fill="#f43f5e"/><circle cx="${-w / 2 + 24}" cy="${-h / 2 + 11}" r="3" fill="#f59e0b"/><circle cx="${-w / 2 + 35}" cy="${-h / 2 + 11}" r="3" fill="#10b981"/>` +
      `<text class="text-note-text" x="${-w / 2 + 15}" y="${-h / 2 + 36}">${tspans}</text>` +
      `</g>`;
  }).join('');
}

function renderAll() {
  renderLinks();
  renderDevices();
  renderTexts();
  updateStatus();
}

// ---------------- 도구 모드 ----------------
const HINTS = {
  select: '라우터 더블클릭 → CLI · 드래그 이동 · 휠 줌 · 스페이스+드래그 팬',
  pan: 'Move 도구: 빈 곳을 드래그해 캔버스를 이동합니다',
  add: '캔버스를 클릭하면 디바이스가 배치됩니다 (Esc 취소)',
  connect: '장비1 클릭 → 포트 지정 → 장비2 클릭 → 포트 지정',
  delete: '삭제할 디바이스나 링크를 클릭하세요',
  ping: 'Ping 시작 디바이스를 클릭하세요 → 다음에 목적지 클릭',
};

function setTool(mode, opts = {}) {
  toolMode = mode;
  if (mode === 'add') pendingAddType = opts.type || pendingAddType;
  if (mode !== 'connect') { connectPendingId = null; connectFirst = null; }
  if (mode !== 'ping') pingPendingId = null;
  svg.classList.toggle('placing', mode === 'add');
  svg.classList.toggle('connecting', mode === 'connect');
  svg.classList.toggle('deleting', mode === 'delete');
  svg.classList.toggle('pingtool', mode === 'ping');
  $$('#toolbar [data-tool], #palette [data-tool]').forEach(b => {
    b.classList.toggle('active', b.dataset.tool === mode);
  });
  $$('#palette [data-add]').forEach(b => {
    b.classList.toggle('active', mode === 'add' && b.dataset.add === pendingAddType);
  });
  $$('#palette [data-cable]').forEach(b => {
    b.classList.toggle('active', mode === 'connect' && b.dataset.cable === cableType);
  });
  $('#canvasHint').textContent = hintForMode(mode);
  renderDevices();
}

// ---------------- 디바이스 배치 ----------------
function placeDevice(type, x, y) {
  snapshotUndo();
  const dev = createDevice(state, type, snapVal(x), snapVal(y));
  state.devices.push(dev);
  selected = { deviceId: dev.id, linkId: null };
  renderAll();
  autosave();
  const names = { pc: 'PC', router: 'Router KR-1000', switch: 'Switch KS-3000', l3switch: 'L3 Switch KS-9000', server: 'Server', text: '텍스트 노트' };
  toast(`${names[type] || type} (${dev.label}) 배치 완료 — 더블클릭해 설정/CLI 열기`);
  return dev;
}

// ---------------- 인터페이스 선택 모달 ----------------
let ifaceResolver = null;
let lastIfacePick = null;

function renderIfacePicker(device, step) {
  const ko = currentLang === 'ko';
  const all = allInterfacesFor(device);
  const stepLabel = step ? (ko ? `장비 ${step} 포트 지정` : `Device ${step} — select port`) : (ko ? '포트 지정' : 'Select port');
  $('#ifaceModalTitle').textContent = `${stepLabel} — ${device.label} (${device.model})`;
  const stepGuide = step === 1
    ? (ko ? '1단계: 첫 번째 장비의 포트를 지정하세요. ' : 'Step 1: pick the port on the first device. ')
    : step === 2
      ? (ko ? '2단계: 두 번째 장비의 포트를 지정하면 연결이 완성됩니다. ' : 'Step 2: pick the port on the second device to finish the link. ')
      : '';
  $('#ifaceModalDesc').textContent = stepGuide + (ko
    ? `${device.hostname} (${device.model})에 연결할 포트를 직접 지정하세요. 사용 중인 포트는 선택할 수 없습니다. 여러 개를 연결하면(LACP 등) 라인들이 순차적으로 벌어집니다.`
    : `Pick the exact port to connect on ${device.hostname} (${device.model}). Ports already in use are disabled. Multiple links to the same device (e.g. LACP) are spaced out in sequence.`);
  const usedNames = new Set(linksOfDevice(state, device.id).map(l => (l.a.deviceId === device.id ? l.a.ifaceName : l.b.ifaceName)));
  const list = $('#ifaceModalList');
  list.innerHTML = all.map(name => {
    const linked = usedNames.has(name) || (device.type === 'router' && !!((device.interfaces || []).find(i => i.name === name)?.linkId));
    return `<button class="iface-pick-btn" data-iface="${esc(name)}" ${linked ? 'disabled' : ''}>
      <b>${esc(name)}</b>
      <small>${linked ? (ko ? 'LINKED (사용 중)' : 'LINKED (in use)') : esc(ifacePortInfo(device, name))}</small></button>`;
  }).join('');
  $$('.iface-pick-btn', list).forEach(btn => {
    btn.addEventListener('click', () => closeIfaceModal(btn.dataset.iface));
  });
}
function ifacePortInfo(device, ifaceName) {
  const ko = currentLang === 'ko';
  if (device.type === 'router') {
    const iface = (device.interfaces || []).find(i => i.name === ifaceName);
    if (!iface) return '';
    const addr = iface.ip ? `${iface.ip} ${iface.mask}` : 'unassigned';
    return `${addr} · ${iface.shutdown ? 'shutdown' : 'up'}`;
  }
  if (device.type === 'switch' || device.type === 'l3switch') {
    const p = getSwitchPort(device, ifaceName);
    if (!p) return '';
    const parts = [p.shutdown ? 'shutdown' : 'up'];
    if (p.routedPort) parts.push(`routed ${p.ip || 'unassigned'}`);
    else if (p.mode === 'trunk') parts.push(`trunk · native VLAN ${p.nativeVlan || 1} · allowed ${p.allowedVlans === 'all' ? 'all' : (p.allowedVlans || []).join(',')}`);
    else parts.push(`access VLAN ${p.accessVlan || 1}`);
    if (p.channelGroup) parts.push(`Po${p.channelGroup} (${p.lacpMode || 'active'})`);
    if (p.portfast) parts.push('portfast');
    return parts.join(' · ');
  }
  return ko ? '포트 1개' : 'single port';
}

function chooseInterface(device, step = null) {
  return new Promise(resolve => {
    const all = allInterfacesFor(device);
    const free = freeInterfacesFor(state, device);
    const ko = currentLang === 'ko';
    if (!free.length) {
      toast(ko ? `${device.label}: 사용 가능한 포트(${all[0] || ''} 등)가 없습니다 (전부 연결됨)` : `${device.label}: no free port available (all in use)`, 'error');
      resolve(null);
      return;
    }
    // 포트가 하나뿐인 장비(PC/Server)는 선택이 자명하므로 바로 확정
    if (all.length === 1) { resolve(all[0]); return; }

    ifaceResolver = resolve;
    lastIfacePick = { device, step };
    renderIfacePicker(device, step);
    $('#ifaceModalBg').classList.add('show');
  });
}
function closeIfaceModal(val = null) {
  $('#ifaceModalBg').classList.remove('show');
  if (ifaceResolver) { const r = ifaceResolver; ifaceResolver = null; r(val); }
}
$('#ifaceModalClose').addEventListener('click', () => closeIfaceModal(null));
$('#ifaceModalCancel').addEventListener('click', () => closeIfaceModal(null));

// ---------------- 연결 / Ping 도구 ----------------
async function handleConnectClick(deviceId) {
  const ko = currentLang === 'ko';
  // 1단계: 장비1 클릭 → 즉시 장비1 포트 지정
  if (!connectFirst) {
    const dev = getDevice(state, deviceId);
    if (!dev) return;
    const iface = await chooseInterface(dev, 1);
    if (!iface) { setTool('connect'); return; }
    connectFirst = { deviceId: dev.id, ifaceName: iface };
    connectPendingId = dev.id;
    renderDevices();
    $('#canvasHint').textContent = ko
      ? `장비 1: ${dev.label}(${ifaceShort(dev, iface)}) 지정됨 — 이제 연결할 상대 디바이스를 클릭하세요`
      : `Device 1: ${dev.label}(${ifaceShort(dev, iface)}) selected — now click the other device`;
    return;
  }
  if (connectFirst.deviceId === deviceId) {
    connectFirst = null;
    connectPendingId = null;
    setTool('connect');
    return;
  }
  // 2단계: 장비2 클릭 → 즉시 장비2 포트 지정 후 연결 완성
  const first = connectFirst;
  const devA = getDevice(state, first.deviceId);
  const devB = getDevice(state, deviceId);
  if (!devA || !devB) { connectFirst = null; connectPendingId = null; return; }
  const ifaceB = await chooseInterface(devB, 2);
  if (!ifaceB) {
    connectFirst = null; connectPendingId = null;
    setTool('connect'); toast(ko ? '연결이 취소되었습니다.' : 'Connection cancelled.', 'error');
    return;
  }
  connectFirst = null;
  connectPendingId = null;
  const ifaceA = first.ifaceName;
  const cableNames = { straight: 'Copper Straight-Through', cross: 'Copper Cross-Over', fiber: 'Fiber' };
  snapshotUndo();
  const link = addLink(state,
    { deviceId: devA.id, ifaceName: ifaceA },
    { deviceId: devB.id, ifaceName: ifaceB },
    cableType);
  selected = { deviceId: null, linkId: link.id };
  renderAll();
  autosave();
  toast(`${cableNames[cableType] || cableType}: ${devA.label}(${ifaceShort(devA, ifaceA)}) ↔ ${devB.label}(${ifaceShort(devB, ifaceB)})`);
  setTool('connect');
}

async function handlePingClick(deviceId) {
  if (!pingPendingId) {
    pingPendingId = deviceId;
    renderDevices();
    const d = getDevice(state, deviceId);
    $('#canvasHint').textContent = simUI(`${d?.label} selected — now click the ping destination device`, `${d?.label} 선택됨 — 이제 Ping 목적지 디바이스를 클릭하세요`);
    return;
  }
  const srcId = pingPendingId;
  pingPendingId = null;
  if (srcId === deviceId) { setTool('ping'); return; }
  const dstDev = getDevice(state, deviceId);
  const dstIP = primaryIP(dstDev);
  setTool('ping');
  if (!dstIP) {
    toast(`${dstDev?.label}: 목적지 IP가 설정되지 않았습니다. 더블클릭해 IP를 먼저 설정하세요.`, 'error');
    return;
  }
  await runPingTrace(srcId, dstIP);
}

// ---------------- 시뮬레이션 엔진 연동 ----------------
const sim = {
  events: [], idx: 0, playing: false, paused: false, speed: 1,
  activeLinkId: null, runId: 0,
};

function ensureEnvelope() {
  let env = packetLayer.querySelector('#envelope');
  if (env) return env;
  env = document.createElementNS('http://www.w3.org/2000/svg', 'g');
  env.setAttribute('id', 'envelope');
  env.innerHTML =
    `<g class="env-inner">` +
    `<rect class="env-stroke" x="-15" y="-11" width="30" height="22" rx="2" fill="#ffffff" stroke="#b91c1c" stroke-width="1.6"/>` +
    `<path class="env-stroke" d="M -15 -11 L 0 1 L 15 -11" fill="none" stroke="#b91c1c" stroke-width="1.6"/>` +
    `<rect class="env-band" x="-15" y="4" width="30" height="3.5" fill="#fca5a5"/>` +
    `<text class="env-text" x="0" y="21" text-anchor="middle" font-size="8" font-weight="700" fill="#b91c1c">ICMP</text>` +
    `<path class="spark" d="M -19 -16 L -16 -11 L -21 -11 Z" fill="#facc15"/>` +
    `<path class="spark spark-b" d="M 16 -15 L 20 -11 L 15 -11 Z" fill="#f59e0b"/>` +
    `</g>`;
  env.style.display = 'none';
  packetLayer.appendChild(env);
  return env;
}
function showEnvelopeAt(x, y, visible = true) {
  const env = ensureEnvelope();
  env.setAttribute('transform', `translate(${x} ${y})`);
  env.style.display = visible ? '' : 'none';
}
function hideEnvelope() { const e = ensureEnvelope(); e.style.display = 'none'; }

// 봉투 라벨/색상을 현재 신호 분류에 맞춘다 (ARP=파랑, ICMP=빨강, TCP=보라, DHCP=주황...)
function setEnvelopeSignal(sig) {
  if (!sig) return;
  const env = ensureEnvelope();
  const color = sig.color || '#b91c1c';
  env.querySelectorAll('.env-stroke').forEach(el => el.setAttribute('stroke', color));
  const band = env.querySelector('.env-band');
  if (band) { band.setAttribute('fill', color); band.setAttribute('opacity', '0.55'); }
  const txt = env.querySelector('.env-text');
  if (txt) {
    txt.textContent = (sig.protocol || 'ICMP').toUpperCase().slice(0, 8);
    txt.setAttribute('fill', color);
  }
}

function waitPausable(ms, runId) {
  return new Promise(resolve => {
    let elapsed = 0, last = performance.now();
    const tick = (now) => {
      if (runId !== sim.runId) return resolve();
      const dt = now - last; last = now;
      if (!sim.paused) elapsed += dt;
      if (elapsed >= ms) return resolve();
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
}

function animateMove(from, to, duration, runId) {
  return new Promise(resolve => {
    let elapsed = 0, last = performance.now();
    const tick = (now) => {
      if (runId !== sim.runId) return resolve();
      const dt = now - last; last = now;
      if (!sim.paused) elapsed += dt;
      const p = Math.min(1, elapsed / duration);
      showEnvelopeAt(from.x + (to.x - from.x) * p, from.y + (to.y - from.y) * p, true);
      if (p >= 1) return resolve();
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
}

const KIND_LABEL = { arp: 'ARP', icmp: 'ICMP', routing: 'Routing', info: 'Info', drop: 'Drop', deliver: 'ICMP', nat: 'NAT', tcp: 'TCP', udp: 'UDP', dhcp: 'DHCP', dns: 'DNS', http: 'HTTP' };

function signalFilterValue() {
  return $('#signalFilter')?.value || 'all';
}
function signalMatchesFilter(ev) {
  const f = signalFilterValue();
  if (f === 'all') return true;
  const sig = ev.signal;
  if (!sig) return f === 'NETWORK';
  if (['PHYSICAL', 'DATA_LINK', 'NETWORK', 'TRANSPORT', 'APPLICATION'].includes(f)) return sig.layer === f;
  return sig.protocol === f;
}

function inspectSignal(ev) {
  const body = $('#signalInspectorBody');
  if (!body) return;
  lastInspectedEv = ev || null;
  const sig = ev?.signal;
  if (!sig) {
    body.innerHTML = '<div style="color:#7a8aa0;font-size:12px;line-height:1.55">' + esc(simUI('This event is a control message, not a signal.', '이 이벤트는 신호가 아닌 제어 메시지입니다.')) + '<br>' + esc(ev?.title || '') + '</div>';
    return;
  }
  const encap = (sig.encapsulated || [sig.type]).map(t => `<span class="encap-chip">${esc(String(t).replaceAll('_', ' '))}</span>`).join('<span class="encap-arrow">▸</span>');
  const ports = (sig.srcPort != null || sig.dstPort != null) ? `${sig.srcPort ?? '*'} → ${sig.dstPort ?? '*'}` : '-';
  const seqAck = (sig.seq != null || sig.ack != null) ? `seq=${sig.seq ?? '-'} ack=${sig.ack ?? '-'} ${sig.flags || ''}`.trim() : (sig.flags || '-');
  const U = simUI;
  const rows = [
    [U('Signal ID', '신호 ID'), sig.id], [U('Class', '분류'), `${sig.layerLabel || ''} · ${sig.label || sig.type}`], [U('Protocol', '프로토콜'), sig.protocol],
    [U('Source MAC', '출발지 MAC'), sig.srcMac || '-'], [U('Destination MAC', '목적지 MAC'), sig.dstMac || '-'],
    [U('Source IP', '출발지 IP'), sig.srcIP || '-'], [U('Destination IP', '목적지 IP'), sig.dstIP || '-'],
    [U('Ports', '포트'), ports], ['TTL', sig.ttl ?? '-'], ['SEQ/ACK', seqAck], [U('Size', '크기'), `${sig.size ?? '-'} bytes`],
  ];
  if (sig.payload) rows.push([U('Payload', '페이로드'), sig.payload]);
  rows.push([U('Device action', '디바이스 동작'), ev.title || ''], [U('Detail', '상세'), ev.info || '']);
  body.innerHTML =
    `<span class="sig-badge" style="--sig:${esc(sig.color || '#64748b')}">${esc(sig.layerShort || '')} ${esc(sig.protocol || '')}</span>` +
    `<div style="font-weight:700;margin:7px 0 2px">${esc(sig.label || sig.type)}</div>` +
    `<div style="color:#7a8aa0;font-size:11px;margin-bottom:6px">${esc(U('Encapsulation (outer → inner)', '캡슐화 (외곽 → 내곽)'))}</div>` +
    `<div class="encap-chain">${encap}</div>` +
    `<table class="sig-kv">${rows.map(([k, v]) => `<tr><th>${esc(k)}</th><td>${esc(v)}</td></tr>`).join('')}</table>`;
}

function renderEventTable() {
  const tbody = $('#eventTableBody');
  const empty = $('#eventEmpty');
  const table = $('#eventTable');
  if (!sim.events.length) {
    empty.style.display = '';
    table.style.display = 'none';
    tbody.innerHTML = '';
    return;
  }
  empty.style.display = 'none';
  table.style.display = '';
  tbody.innerHTML = sim.events.map((ev, i) => {
    if (!signalMatchesFilter(ev)) return '';
    const dev = getDevice(state, ev.deviceId);
    const devName = dev ? `${dev.label}` : (ev.deviceId || '-');
    const phase = ev.phase === 'reply' ? simUI(' (reply)', ' (응답)') : ev.phase === 'request' ? simUI(' (request)', ' (요청)') : '';
    const rowCls = ev.kind === 'drop' ? ' drop-row' : ev.kind === 'deliver' ? ' deliver-row' : '';
    const stateCls = i < sim.idx ? ' done' : i === sim.idx && (sim.playing || sim.idx > 0) ? ' active' : '';
    const sig = ev.signal;
    const sigCell = sig
      ? `<span class="sig-badge" style="--sig:${esc(sig.color || '#64748b')}">${esc(sig.layerShort || '')} ${esc(sig.protocol || '')}</span><br><span style="color:#7a8aa0;font-size:10.5px">${esc(sig.label || '')}${phase}</span>`
      : `${esc(KIND_LABEL[ev.kind] || ev.kind)}${phase}`;
    return `<tr data-idx="${i}" class="${rowCls}${stateCls}" title="${esc(simUI('Click to show in SIGNAL INSPECTOR', '클릭하면 SIGNAL INSPECTOR에 표시'))}">` +
      `<td>${ev.t.toFixed(1)}s</td><td>${esc(devName)}</td>` +
      `<td>${sigCell}</td>` +
      `<td><b>${esc(ev.title)}</b>${ev.info ? `<br><span style="color:#5b7189">${esc(ev.info)}</span>` : ''}</td></tr>`;
  }).join('');
}

function markEventRow(idx) {
  $$('#eventTableBody tr').forEach(tr => {
    const i = Number(tr.dataset.idx);
    tr.classList.toggle('active', i === idx);
    tr.classList.toggle('done', i < idx);
  });
  const active = $(`#eventTableBody tr[data-idx="${idx}"]`);
  if (active) active.scrollIntoView({ block: 'nearest' });
  if (sim.events[idx]) inspectSignal(sim.events[idx]);
}

function updateSimButtons() {
  $('#simPlayBtn').disabled = sim.playing || !sim.events.length;
  $('#simPauseBtn').disabled = !sim.playing;
  $('#simStepBtn').disabled = !sim.events.length;
  $('#simResetBtn').disabled = !sim.events.length;
}

async function processOneEvent(ev, runId) {
  if (ev.signal) setEnvelopeSignal(ev.signal);
  if (ev.linkId && (ev.fromId && ev.toId)) {
    const from = getDevice(state, ev.fromId);
    const to = getDevice(state, ev.toId);
    if (from && to) {
      sim.activeLinkId = ev.linkId;
      renderLinks();
      const link = state.links.find(l => l.id === ev.linkId);
      const ep = link ? linkEndpoints(link) : null;
      if (ep) {
        const forward = ep.a.id === from.id;
        await animateMove(
          { x: forward ? ep.ax : ep.bx, y: forward ? ep.ay : ep.by },
          { x: forward ? ep.bx : ep.ax, y: forward ? ep.by : ep.ay },
          650 / sim.speed, runId);
      } else {
        await animateMove(from, to, 650 / sim.speed, runId);
      }
      sim.activeLinkId = null;
      renderLinks();
      return;
    }
  }
  const dev = getDevice(state, ev.deviceId);
  if (dev) showEnvelopeAt(dev.x, dev.y, ev.kind !== 'info');
  await waitPausable(320 / sim.speed, runId);
}

async function playSim() {
  if (sim.playing) return;
  if (sim.idx >= sim.events.length) resetSim();
  if (!sim.events.length) return;
  const runId = ++sim.runId;
  sim.playing = true;
  sim.paused = false;
  updateSimButtons();
  while (sim.idx < sim.events.length && sim.playing && runId === sim.runId) {
    const ev = sim.events[sim.idx];
    markEventRow(sim.idx);
    await processOneEvent(ev, runId);
    if (runId !== sim.runId) break;
    sim.idx++;
    markEventRow(sim.idx);
  }
  if (runId === sim.runId) {
    sim.playing = false;
    if (sim.idx >= sim.events.length) hideEnvelope();
    updateSimButtons();
  }
}

// ping을 실제로 하나씩: 시도별로 패킷을 재생하고 결과 문자/줄을 그때그때 찍는다.
async function playPingSequential(info, printAttempt) {
  const trace = info.trace;
  const attempts = trace?.attempts || [];
  if (simMode || attempts.length < 2 || !trace?.events?.length) return false;
  const arpSeg = trace.events.filter(ev => (ev.phase || '') === 'attempt-1-arp');
  let repSeg = trace.events.filter(ev => ['dns', 'request', 'reply', 'icmp-error'].includes(ev.phase || ''));
  if (!arpSeg.length && !repSeg.length) repSeg = trace.events;
  if (!repSeg.length && !arpSeg.length) return false;
  const runId = ++sim.runId;
  sim.playing = true;
  const prevSpeed = sim.speed;
  sim.speed = prevSpeed * 3;
  try {
    for (let i = 0; i < attempts.length; i++) {
      if (runId !== sim.runId) break;
      const seg = (i === 0 && arpSeg.length) ? arpSeg : repSeg;
      for (const ev of seg) {
        if (runId !== sim.runId) break;
        await processOneEvent(ev, runId);
      }
      if (runId !== sim.runId) break;
      await printAttempt(i, attempts[i]);
      if (i < attempts.length - 1) await waitPausable(380 / Math.max(0.3, prevSpeed), runId);
    }
  } finally {
    sim.speed = prevSpeed;
  }
  if (runId === sim.runId) {
    sim.playing = false;
    sim.idx = sim.events.length;
    markEventRow(sim.idx);
    hideEnvelope();
    updateSimButtons();
  }
  return true;
}

function resetSim() {
  sim.runId++;
  sim.playing = false;
  sim.paused = false;
  sim.idx = 0;
  sim.activeLinkId = null;
  sim.lastTrace = null;
  sim.lastLabel = null;
  lastInspectedEv = null;
  hideEnvelope();
  renderLinks();
  $$('#eventTableBody tr').forEach(tr => tr.classList.remove('active', 'done'));
  updateSimButtons();
}

function emitSimLog(trace, label) {
  const U = simUI;
  const partialNote = trace.receivedPackets !== undefined && trace.totalPackets !== undefined ? ` (${trace.receivedPackets}/${trace.totalPackets} ${U('received', '수신')}${trace.firstPacketArpTimeout ? U(', first packet ARP timeout', ', 첫 패킷 ARP 타임아웃') : ''})` : '';
  logSim(`── ${label || `ping → ${trace.dstIP}`} : ${trace.success ? `${U('SUCCESS (request+reply complete)', 'SUCCESS (요청+응답 완료)')}${partialNote}` : 'FAILED'} ──`, trace.success ? 'ok' : 'fail');
  for (const h of (trace.hops || [])) {
    const a = getDevice(state, h.fromId), b = getDevice(state, h.toId);
    logSim(`  ${a?.label || h.fromId} → ${b?.label || h.toId}  ${h.info || ''}`);
  }
  for (const ev of (trace.events || [])) {
    if (ev.kind === 'drop') logSim(`  ✕ ${ev.info}`, 'fail');
  }
}

function rebuildSimLog() {
  const log = $('#simLog');
  if (!log || !sim.lastTrace) return;
  log.innerHTML = '';
  emitSimLog(sim.lastTrace, sim.lastLabel);
}

function populateSim(trace, label) {
  sim.runId++;
  sim.events = trace.events || [];
  sim.lastTrace = trace;
  sim.lastLabel = label;
  sim.idx = 0;
  sim.playing = false;
  sim.paused = false;
  sim.activeLinkId = null;
  renderEventTable();
  emitSimLog(trace, label);
  const first = sim.events.find(e => e.deviceId);
  if (first) {
    if (first.signal) setEnvelopeSignal(first.signal);
    const d = getDevice(state, first.deviceId);
    if (d) showEnvelopeAt(d.x, d.y, true);
    inspectSignal(first);
  }
  updateSimButtons();
}

async function runSignalTrace(trace, label) {
  $('#simPanel').classList.remove('hidden');
  populateSim(trace, label);
  if (simMode) {
    toast('Simulation mode: press Play or Step to replay the signal flow.');
  } else {
    await playSim();
  }
  return trace;
}

async function runPingTrace(srcId, dstIP) {
  const src = getDevice(state, srcId);
  const trace = pingTrace(state, srcId, dstIP);
  return runSignalTrace(trace, `${src?.label || srcId} → ${dstIP} ping`);
}

// Simulation 패널 컨트롤
$('#simPlayBtn').addEventListener('click', () => { playSim(); });
$('#simPauseBtn').addEventListener('click', () => { sim.paused = true; });
$('#simResetBtn').addEventListener('click', () => resetSim());
$('#simCloseBtn').addEventListener('click', () => { resetSim(); $('#simPanel').classList.add('hidden'); });
$('#simStepBtn').addEventListener('click', async () => {
  if (sim.playing) { sim.paused = true; sim.playing = false; }
  if (sim.idx >= sim.events.length) resetSim();
  if (!sim.events.length) return;
  const runId = ++sim.runId;
  sim.paused = false;
  const ev = sim.events[sim.idx];
  markEventRow(sim.idx);
  await processOneEvent(ev, runId);
  if (runId === sim.runId) {
    sim.idx++;
    markEventRow(sim.idx);
    if (sim.idx >= sim.events.length) hideEnvelope();
  }
  updateSimButtons();
});
$('#simSpeed').addEventListener('input', (e) => {
  sim.speed = Number(e.target.value) / 100;
  $('#simSpeedVal').textContent = `${sim.speed.toFixed(2).replace(/0$/, '')}x`;
});
$('#signalFilter')?.addEventListener('change', () => renderEventTable());
$('#eventTableBody')?.addEventListener('click', (e) => {
  const tr = e.target.closest?.('tr[data-idx]');
  if (!tr) return;
  const ev = sim.events[Number(tr.dataset.idx)];
  if (ev) inspectSignal(ev);
});

// ---------------- 모드 토글 (Realtime / Simulation) ----------------
function setSimMode(on) {
  simMode = on;
  $('#modeRealtime').className = on ? '' : 'active-realtime';
  $('#modeSimulation').className = on ? 'active-sim' : '';
  $('#statusMode').textContent = on ? tDyn('modeSim') : tDyn('modeReal');
  $('#modeDot').style.background = on ? '#f39c12' : '#2ecc71';
  if (on) $('#simPanel').classList.remove('hidden');
  toast(on ? 'Simulation 모드 — ping 실행 시 이벤트 목록이 생성되고 Play로 재생합니다.' : 'Realtime 모드 — ping이 즉시 애니메이션됩니다.');
}
$('#modeRealtime').addEventListener('click', () => setSimMode(false));
$('#modeSimulation').addEventListener('click', () => setSimMode(true));

// ---------------- 디바이스 윈도우 ----------------
function bringToFront(win) {
  win.style.zIndex = ++zCounter;
}
function clampWindow(win) {
  const maxX = Math.max(0, canvasWrap.clientWidth - win.offsetWidth - 8);
  const maxY = Math.max(0, canvasWrap.clientHeight - win.offsetHeight - 8);
  win.style.left = `${Math.min(Math.max(6, parseInt(win.style.left || '60', 10)), Math.max(6, maxX))}px`;
  win.style.top = `${Math.min(Math.max(6, parseInt(win.style.top || '40', 10)), Math.max(6, maxY))}px`;
}
function makeWindow(device, title, subtitle, extraClass = '') {
  const win = document.createElement('div');
  win.className = `win ${extraClass}`;
  win.dataset.deviceId = device.id;
  const openCount = $$('.win', windowsLayer).length;
  win.style.left = `${Math.min(50 + openCount * 34, Math.max(10, canvasWrap.clientWidth - 640))}px`;
  win.style.top = `${Math.min(36 + openCount * 30, Math.max(10, canvasWrap.clientHeight - 460))}px`;
  win.innerHTML =
    `<div class="win-header"><span>${esc(title)}</span><span class="win-sub">${esc(subtitle)}</span>` +
    `<button class="win-min" title="${simUI('Minimize', '최소화')}">—</button><button class="win-close" title="${simUI('Close', '닫기')}">✕</button></div>`;
  bringToFront(win);
  win.addEventListener('pointerdown', () => bringToFront(win));
  $('.win-close', win).addEventListener('click', (e) => { e.stopPropagation(); win.remove(); });
  $('.win-min', win).addEventListener('click', (e) => { e.stopPropagation(); win.classList.toggle('minimized'); });
  const header = $('.win-header', win);
  header.addEventListener('pointerdown', (e) => {
    if (e.target.closest('button')) return;
    const startX = e.clientX, startY = e.clientY;
    const origL = win.offsetLeft, origT = win.offsetTop;
    const move = (ev) => {
      win.style.left = `${Math.max(0, Math.min(canvasWrap.clientWidth - 80, origL + ev.clientX - startX))}px`;
      win.style.top = `${Math.max(0, Math.min(canvasWrap.clientHeight - 40, origT + ev.clientY - startY))}px`;
    };
    const up = () => {
      document.removeEventListener('pointermove', move);
      document.removeEventListener('pointerup', up);
    };
    document.addEventListener('pointermove', move);
    document.addEventListener('pointerup', up);
  });
  windowsLayer.appendChild(win);
  return win;
}
function findWindow(deviceId) {
  return $(`.win[data-device-id="${deviceId}"]`, windowsLayer);
}

// 터미널 출력 스크롤 정책:
// - 출력 중에는 맨 아래를 보고 있을 때만 따라가고, 위를 읽는 중이거나 텍스트를 드래그 복사 중이면 스크롤하지 않는다.
// - 키를 누르면 맨 아래로 이동한다 (호출부에서 toBottom()).
function makeTermWriter(out) {
  const hasSelection = () => {
    try { const sel = window.getSelection(); return !!(sel && !sel.isCollapsed && sel.toString().length > 0); } catch { return false; }
  };
  const follow = () => (out.scrollHeight - out.scrollTop - out.clientHeight < 48) && !hasSelection();
  return {
    print(text) {
      const go = follow();
      out.textContent += (text ? `${text}\n` : '\n');
      if (go) out.scrollTop = out.scrollHeight;
    },
    write(text) {
      const go = follow();
      out.textContent += text;
      if (go) out.scrollTop = out.scrollHeight;
    },
    toBottom() { out.scrollTop = out.scrollHeight; },
  };
}

// 창 어디를 클릭하든 프롬프트 입력에 포커스 (드래그 복사는 방해하지 않음)
function bindClickFocus(win, input, isActiveTab) {
  let down = null;
  win.addEventListener('pointerdown', (e) => {
    if (e.target.closest('button')) return;
    down = { x: e.clientX, y: e.clientY };
  });
  win.addEventListener('pointerup', (e) => {
    if (!down) return;
    const moved = Math.hypot(e.clientX - down.x, e.clientY - down.y);
    down = null;
    if (moved < 6 && (!isActiveTab || isActiveTab())) input?.focus();
  });
}
function closeWindowFor(deviceId) {
  findWindow(deviceId)?.remove();
}

// ---- 라우터 CLI 윈도우 ----
function openCliWindow(device) {
  const existing = findWindow(device.id);
  if (existing) {
    bringToFront(existing);
    existing.classList.remove('minimized');
    $('.term-input', existing)?.focus();
    return;
  }
  const isNewSession = !sessions.has(device.id);
  if (isNewSession) sessions.set(device.id, createSession(device));
  const session = sessions.get(device.id);
  const win = makeWindow(device, `${device.label} — ${device.hostname}`, `${device.model} · ${device.type === 'switch' ? 'Switch CLI' : 'CLI'}`, 'cli-win');
  win.insertAdjacentHTML('beforeend',
    `<div class="term">
       <div class="term-output"></div>
       <div class="term-input-row"><span class="term-prompt"></span><input class="term-input" autocomplete="off" spellcheck="false"></div>
       <div class="term-foot"><span>CLI — <b>?</b> for help · ↑↓ command history</span><span class="term-mode"></span></div>
     </div>`);
  translateSubtree(win);
  const out = $('.term-output', win);
  const promptEl = $('.term-prompt', win);
  const input = $('.term-input', win);
  const modeEl = $('.term-mode', win);
  let histIdx = -1;

  const termWriter = makeTermWriter(out);
  const termPrint = (text) => termWriter.print(text);
  const termWrite = (text) => termWriter.write(text);
  const refreshPrompt = () => {
    promptEl.textContent = promptFor(device, session);
    const modeNames = { user: 'User EXEC', priv: 'Privileged EXEC', global: 'Global Configuration', iface: 'Interface Configuration', rip: 'Router RIP', ospf: 'Router OSPF', eigrp: 'Router EIGRP', bgp: 'Router BGP', line: 'Line Configuration', 'acl-std': 'Standard ACL', 'acl-ext': 'Extended ACL', vlan: 'VLAN Configuration' };
    modeEl.textContent = modeNames[session.mode] || session.mode;
  };

  win._termPrint = termPrint;
  if (device.bannerMotd) termPrint(device.bannerMotd);
  termPrint(`${device.hostname} (${device.model}) — Kopolio NetOS`);
  termPrint(`Connected — "?" for help · Tab to complete · "enable" for Privileged EXEC`);
  if (isNewSession) {
    // 이미 수립된 인접/STP 상태를 부팅 로그처럼 표시 (실제 장비 콘솔과 동일)
    try {
      const cap = captureNeighborState(state);
      for (const kind of ['ospf', 'eigrp', 'bgp']) {
        for (const adj of cap[kind].values()) {
          if (adj.aId === device.id || adj.bId === device.id) {
            for (const line of neighborLogLines(kind, adj, device.id, true)) termPrint(line);
          }
        }
      }
      for (const [key, st] of cap.stp) {
        const sep = key.indexOf('|');
        if (key.slice(0, sep) !== device.id) continue;
        if (st === 'blocking') termPrint(`%SPANTREE-5-PORTSTATE: Port ${key.slice(sep + 1)} entered ${device.spanningTree?.mode === 'rstp' ? 'discarding' : 'blocking'} state`);
      }
    } catch { /* 로그 실패는 무시 */ }
  }
  refreshPrompt();

  input.addEventListener('keydown', async (e) => {
    termWriter.toBottom(); // 키를 누르면 맨 아래로
    if (e.ctrlKey && e.key.toLowerCase() === 'c') {
      if (session.pending) {
        session.pending = null;
        termPrint('^C');
        refreshPrompt();
      }
      e.preventDefault();
      return;
    }
    // '?' 는 엔터 없이 즉시 도움말이 뜬다 (실제 장비 CLI와 동일)
    if (e.key === '?' && !e.ctrlKey && !e.metaKey && !e.altKey && !session.pending) {
      e.preventDefault();
      const before = input.value;
      termPrint(`${promptFor(device, session)}${before}?`);
      termPrint(getHelpText(device, session, before));
      refreshPrompt();
      return;
    }
    if (e.key === 'Tab') {
      e.preventDefault();
      const before = input.value;
      const comp = completeCommand(device, session, before);
      if (comp.value !== before) input.value = comp.value;
      if (comp.candidates?.length && comp.value === before) {
        termPrint(`${promptFor(device, session)}${before}`);
        for (const c of comp.candidates) termPrint(`  ${c.name.padEnd(18)}${c.desc || ''}`);
      }
      return;
    }
    if (e.key === 'ArrowUp') {
      const hist = session.history;
      if (hist.length) {
        if (histIdx === -1) histIdx = hist.length;
        histIdx = Math.max(0, histIdx - 1);
        input.value = hist[histIdx] || '';
        e.preventDefault();
      }
    } else if (e.key === 'ArrowDown') {
      const hist = session.history;
      if (histIdx >= 0) {
        histIdx++;
        input.value = histIdx >= hist.length ? '' : hist[histIdx];
        if (histIdx >= hist.length) histIdx = -1;
        e.preventDefault();
      }
    } else if (e.key === 'Enter') {
      const raw = input.value;
      termPrint(`${promptFor(device, session)}${raw}`);
      input.value = '';
      histIdx = -1;
      const res = executeCommand(state, device, session, raw);
      const meta = res.meta || {};
      const info = meta.pingInfo || meta.traceInfo;
      if (info && info.trace) {
        for (const line of info.prefix) termPrint(line);
        $('#simPanel').classList.remove('hidden');
        populateSim(info.trace, `${device.label} ${meta.pingInfo ? 'ping' : 'traceroute'} → ${info.dstIP}`);
        // ping은 시도 하나씩: 재생 → 문자 찍기 반복 (Cisco CLI처럼 .!!!! 가 차례로 찍힘)
        const bodyChars = meta.pingInfo && info.trace.attempts?.length ? String(info.suffix[0] || '') : '';
        const sequential = bodyChars.length >= 2 && !simMode
          ? await playPingSequential(info, async (i) => { termWrite(bodyChars[i] || ''); })
          : false;
        if (sequential) {
          termPrint('');
          for (const line of info.suffix.slice(1)) termPrint(line);
        } else {
          if (!simMode) await playSim();
          else logSim('  (Simulation mode — press Play in the panel)', 'warn');
          for (const line of info.suffix) termPrint(line);
        }
      } else if (res.output) {
        termPrint(res.output);
      }
      // 다른 라우터의 인터페이스 상태가 바뀐 syslog는 그 라우터의 열린 CLI에도 찍는다
      for (const se of res.meta?.syslogEvents || []) {
        if (se.deviceId === device.id) continue;
        findWindow(se.deviceId)?._termPrint?.(se.lines.join('\n'));
      }
      refreshPrompt();
      renderAll();
      autosave();
      clampWindow(win);
    }
  });
  bindClickFocus(win, input);
  setTimeout(() => input.focus(), 30);
}

// ---- PC / Server 설정 윈도우 ----
function openEndpointWindow(device) {
  const existing = findWindow(device.id);
  if (existing) {
    bringToFront(existing);
    existing.classList.remove('minimized');
    return;
  }
  const isServer = device.type === 'server';
  const win = makeWindow(device, `${device.label}`, isServer ? 'Server — KS-100 Services' : 'PC — Command Prompt / Web Browser');
  const net = device.net || { ip: '', mask: '', gateway: '' };
  const dhcpCfg = device.dhcpConfig || { enabled: true, poolStart: '192.168.1.100', poolEnd: '192.168.1.199', mask: '255.255.255.0', gateway: '192.168.1.1' };
  const servicesBlock = isServer
    ? `<div style="border:1px solid #d3dde8;border-radius:8px;padding:10px 12px;margin-bottom:14px;background:#f8fafc">
         <label style="font-weight:700;font-size:13px"><input type="checkbox" class="s-dhcp-enabled" ${dhcpCfg.enabled ? 'checked' : ''}> DHCP Server</label>
         <div class="form-grid" style="margin-top:8px">
           <label>Pool Start</label><input class="s-pool-start" value="${esc(dhcpCfg.poolStart)}">
           <label>Pool End</label><input class="s-pool-end" value="${esc(dhcpCfg.poolEnd)}">
           <label>Mask</label><input class="s-pool-mask" value="${esc(dhcpCfg.mask)}">
           <label>Gateway</label><input class="s-pool-gw" value="${esc(dhcpCfg.gateway)}">
         </div>
         <div style="text-align:right;margin-top:8px"><button class="secondary-btn s-dhcp-apply">Apply DHCP</button></div>
       </div>
       <div style="border:1px solid #d3dde8;border-radius:8px;padding:10px 12px;margin-bottom:14px;background:#f8fafc">
         <div class="form-grid">
           <label><input type="checkbox" class="s-web-enabled" ${device.web?.enabled !== false ? 'checked' : ''}> Web Server (HTTP)</label><input class="s-web-port" value="${esc(device.web?.port || 80)}" style="max-width:80px">
           <label><input type="checkbox" class="s-dns-enabled" ${device.dnsEnabled !== false ? 'checked' : ''}> DNS Server</label>
           <label><input type="checkbox" class="s-ntp-enabled" ${device.ntp?.enabled !== false ? 'checked' : ''}> NTP Server</label><input class="s-ntp-stratum" value="${esc(device.ntp?.stratum || 2)}" style="max-width:80px">
         </div>
         <div style="display:grid;grid-template-columns:1fr 1fr auto;gap:6px;margin-top:8px">
           <input class="s-dns-rec-name" placeholder="DNS name (e.g. web.local)">
           <input class="s-dns-rec-ip" placeholder="IP address">
           <button class="secondary-btn s-dns-rec-add">Add Record</button>
         </div>
         <div class="s-dns-rec-list" style="font-size:12px;color:#5b7189;margin-top:6px">${esc(Object.entries(device.dnsRecords || {}).map(([n, ip]) => `${n} → ${ip}`).join(' · ') || 'No DNS records yet ({ hostname: server IP } is automatic)')}</div>
         <div style="text-align:right;margin-top:8px"><button class="secondary-btn s-svc-apply">Apply Services</button></div>
       </div>`
    : '';
  win.insertAdjacentHTML('beforeend',
    `<div class="win-tabs">
       <button data-tab="config" class="active">IP Configuration</button>
       ${isServer
         ? `<button data-tab="ping">Ping</button><button data-tab="services">Services</button>`
         : `<button data-tab="cmd">Command Prompt</button><button data-tab="browser">Web Browser</button>`}
     </div>
     <div class="win-body">
       <div class="tab-page" data-page="config">
         <div class="radio-row" style="margin-bottom:12px">
           <label><input type="radio" class="r-dhcp" name="dhcp-${device.id}" ${net.dhcp ? 'checked' : ''}> DHCP</label>
           <label><input type="radio" class="r-static" name="dhcp-${device.id}" ${net.dhcp ? '' : 'checked'}> Static</label>
           <span style="color:#7a8aa0;font-size:12px">(or run ipconfig /renew in Command Prompt)</span>
         </div>
         <div class="form-grid">
           <label>IP Address</label><input class="f-ip" value="${esc(net.ip)}" placeholder="192.168.1.10">
           <label>Subnet Mask</label><input class="f-mask" value="${esc(net.mask)}" placeholder="255.255.255.0">
           <label>Default Gateway</label><input class="f-gw" value="${esc(net.gateway)}" placeholder="192.168.1.1">
         </div>
         <div style="display:flex;gap:8px;margin-top:14px;justify-content:flex-end">
           <button class="secondary-btn f-close">Close</button>
           <button class="primary-btn f-apply">Apply</button>
         </div>
       </div>
       ${isServer ? `
       <div class="tab-page" data-page="ping" style="display:none">
         <div class="form-grid" style="grid-template-columns:130px 1fr auto">
           <label>Destination IP</label><input class="p-dst" placeholder="192.168.2.10">
           <button class="primary-btn p-go">Run Ping</button>
         </div>
         <div class="ping-output p-out">Ping results appear here. Set an IP and gateway in the IP Configuration tab first.</div>
         <div style="display:flex;gap:8px;margin-top:12px;justify-content:flex-end">
           <button class="secondary-btn f-close2">Close</button>
         </div>
       </div>
       <div class="tab-page" data-page="services" style="display:none">
         ${servicesBlock}
         <div style="font-weight:700;font-size:13px;margin-bottom:8px">Service Tests (sent as signals)</div>
         <div class="form-grid" style="grid-template-columns:130px 1fr 1fr auto">
           <label>HTTP GET</label><input class="s-http-host" placeholder="Server IP (blank = first server)"><input class="s-http-path" value="/"><button class="primary-btn s-http-go">GET</button>
           <label>DNS Query</label><input class="s-dns-server" placeholder="DNS server IP"><input class="s-dns-name" placeholder="e.g. Server0 or web.local"><button class="primary-btn s-dns-go">Query</button>
           <label>TCP Connect</label><input class="s-tcp-host" placeholder="Host IP"><input class="s-tcp-port" value="23" style="max-width:90px"><button class="primary-btn s-tcp-go">Connect</button>
           <label>NTP Sync</label><input class="s-ntp-host" placeholder="NTP server IP (blank = first NTP server)"><span></span><button class="primary-btn s-ntp-go">Sync</button>
         </div>
         <div class="ping-output s-out">HTTP/DNS/TCP/NTP results appear here; the signal flow is shown in the Simulation panel below.</div>
       </div>` : `
       <div class="tab-page" data-page="cmd" style="display:none">
         <div class="term" style="min-height:260px">
           <div class="term-output pc-out"></div>
           <div class="term-input-row"><span class="term-prompt pc-prompt"></span><input class="term-input pc-input" autocomplete="off" spellcheck="false"></div>
           <div class="term-foot"><span>Command Prompt — type <b>help</b> · ping / tracert / ipconfig / nslookup / telnet / ntpdate</span></div>
         </div>
       </div>
       <div class="tab-page" data-page="browser" style="display:none">
         <div style="display:flex;gap:6px;margin-bottom:10px">
           <input class="b-addr" value="http://${esc(primaryIP(state.devices.find(d => d.type === 'server')) || '')}/" style="flex:1" placeholder="http://192.168.1.100/ or server name">
           <button class="primary-btn b-go">Go</button>
         </div>
         <div class="b-status" style="font-size:12px;color:#5b7189;margin-bottom:8px">Enter a server IP or name, then press Go. DNS → TCP → HTTP signals are played in the Simulation panel.</div>
         <div class="b-view ping-output" style="min-height:220px;background:#fff;color:#263241"></div>
       </div>`}
     </div>`);
  translateSubtree(win);

  $$('.win-tabs button', win).forEach(btn => {
    btn.addEventListener('click', () => {
      $$('.win-tabs button', win).forEach(b => b.classList.toggle('active', b === btn));
      $$('.tab-page', win).forEach(p => { p.style.display = p.dataset.page === btn.dataset.tab ? '' : 'none'; });
    });
  });
  async function runDhcpForEndpoint() {
    const statusEl = $('.s-dhcp-status', win);
    if (statusEl) statusEl.textContent = simUI('Sending DHCP Discover...', 'DHCP Discover 전송 중...');
    const trace = dhcpExchange(state, device.id);
    const result = await runSignalTrace(trace, `${device.label} DHCP`);
    renderAll();
    autosave();
    if (result.success) {
      if (win.isConnected) {
        $('.f-ip', win).value = device.net.ip;
        $('.f-mask', win).value = device.net.mask;
        $('.f-gw', win).value = device.net.gateway;
        const rDhcp = $('.r-dhcp', win);
        if (rDhcp) rDhcp.checked = true;
      }
      if (statusEl) statusEl.textContent = simUI(`Lease complete: ${result.assignedIp} (mask ${result.mask}, gw ${result.gateway})`, `임대 완료: ${result.assignedIp} (mask ${result.mask}, gw ${result.gateway})`);
      toast(`DHCP 임대 완료: ${device.label} = ${result.assignedIp}`, 'success');
    } else {
      if (statusEl) statusEl.textContent = simUI(`DHCP failed (${result.reason}) — connect a DHCP server in the same switch domain`, `DHCP 실패 (${result.reason}) — 같은 스위치 도메인에 DHCP 서버를 연결하세요`);
      toast(`DHCP 실패: ${result.reason}`, 'error');
    }
    return result;
  }

  const apply = async () => {
    if ($('.r-dhcp', win)?.checked) { await runDhcpForEndpoint(); return; }
    const ip = $('.f-ip', win).value.trim();
    const mask = $('.f-mask', win).value.trim();
    const gw = $('.f-gw', win).value.trim();
    if (ip && !isValidIP(ip)) { toast(`유효하지 않은 IP 주소: ${ip}`, 'error'); return; }
    if (ip && mask && !isValidMask(mask)) { toast(`유효하지 않은 서브넷 마스크: ${mask}`, 'error'); return; }
    if (gw && !isValidIP(gw)) { toast(`유효하지 않은 게이트웨이: ${gw}`, 'error'); return; }
    if (!device.net) device.net = { ip: '', mask: '', gateway: '' };
    device.net.ip = ip; device.net.mask = mask; device.net.gateway = gw; device.net.dhcp = false;
    renderAll();
    autosave();
    toast(`${device.label} IP 설정 적용됨${ip ? ` (${ip})` : ''}`, 'success');
  };
  $('.f-apply', win).addEventListener('click', apply);
  $('.f-close', win).addEventListener('click', () => win.remove());
  $('.f-close2', win)?.addEventListener('click', () => win.remove());

  $('.p-go', win)?.addEventListener('click', async () => {
    const dst = $('.p-dst', win).value.trim();
    const out = $('.p-out', win);
    if (!isValidIP(dst)) { out.textContent = simUI('Reply from ... — enter a valid destination IP.', 'Reply from ... — 유효한 목적지 IP를 입력하세요.'); return; }
    out.textContent = `Sending ping to ${dst} ...`;
    const trace = await runPingTrace(device.id, dst);
    const { body, summary } = buildPingResultLines(trace, 5);
    const lines = [`Ping ${dst} ...`, body, summary];
    if (!trace.success) {
      const dropEv = (trace.events || []).find(e => e.kind === 'drop');
      if (dropEv) lines.push(simUI(`Reason: ${dropEv.info}`, `이유: ${dropEv.info}`));
    }
    out.textContent = lines.join('\n');
  });

  // ---- Services 탭 ----
  const firstServerIP = () => {
    const s = state.devices.find(d => d.type === 'server');
    return s ? primaryIP(s) : '';
  };
  $('.s-dhcp-go', win)?.addEventListener('click', runDhcpForEndpoint);
  $('.s-dhcp-apply', win)?.addEventListener('click', () => {
    const poolStart = $('.s-pool-start', win).value.trim();
    const poolEnd = $('.s-pool-end', win).value.trim();
    const poolMask = $('.s-pool-mask', win).value.trim();
    const poolGw = $('.s-pool-gw', win).value.trim();
    if (!isValidIP(poolStart) || !isValidIP(poolEnd) || !isValidMask(poolMask)) { toast('DHCP 풀 설정(IP/마스크)이 유효하지 않습니다.', 'error'); return; }
    device.dhcpConfig = { enabled: $('.s-dhcp-enabled', win).checked, poolStart, poolEnd, mask: poolMask, gateway: poolGw };
    autosave();
    toast('DHCP 서버 설정을 적용했습니다.', 'success');
  });
  $('.s-http-go', win)?.addEventListener('click', async () => {
    const out = $('.s-out', win);
    const host = $('.s-http-host', win).value.trim() || firstServerIP();
    const path = $('.s-http-path', win).value.trim() || '/';
    if (!isValidIP(host)) { out.textContent = simUI('Enter the HTTP target IP. (auto-selected if a server device exists)', 'HTTP 대상 IP를 입력하세요. (서버 디바이스가 있으면 자동 선택됩니다)'); return; }
    out.textContent = simUI(`GET ${path} → ${host} ... (sending TCP handshake + HTTP signals)`, `GET ${path} → ${host} ... (TCP handshake + HTTP 신호 전송 중)`);
    const trace = await runSignalTrace(httpGet(state, device.id, host, path), `HTTP GET ${host}${path}`);
    out.textContent = trace.success ? trace.responseBody : simUI(`HTTP connection failed (${trace.reason}) — check the target 80/tcp (HTTP) service.`, `HTTP 연결 실패 (${trace.reason}) — 대상의 80/tcp (HTTP 서버) 서비스를 확인하세요.`);
  });
  $('.s-dns-go', win)?.addEventListener('click', async () => {
    const out = $('.s-out', win);
    const serverIP = $('.s-dns-server', win).value.trim() || firstServerIP();
    const name = $('.s-dns-name', win).value.trim();
    if (!isValidIP(serverIP) || !name) { out.textContent = simUI('Enter the DNS server IP and a query name.', 'DNS 서버 IP와 질의 이름을 입력하세요.'); return; }
    out.textContent = `DNS Query: ${name} @ ${serverIP} ...`;
    const trace = await runSignalTrace(dnsQuery(state, device.id, serverIP, name), `DNS ${name} @ ${serverIP}`);
    out.textContent = trace.success ? `DNS Reply: ${name} -> ${trace.answerIp}` : simUI(`DNS failed (${trace.reason}) — check the server DNS service/records.`, `DNS 실패 (${trace.reason}) — 서버의 DNS 서비스/레코드를 확인하세요.`);
  });
  $('.s-tcp-go', win)?.addEventListener('click', async () => {
    const out = $('.s-out', win);
    const host = $('.s-tcp-host', win).value.trim();
    const port = parseInt($('.s-tcp-port', win).value, 10) || 23;
    if (!isValidIP(host)) { out.textContent = simUI('Enter the TCP target IP.', 'TCP 대상 IP를 입력하세요.'); return; }
    out.textContent = `TCP SYN → ${host}:${port} ...`;
    const trace = await runSignalTrace(tcpConnect(state, device.id, host, port), `TCP ${host}:${port}`);
    out.textContent = trace.success
      ? simUI(`TCP connected: ${host}:${port} (${trace.service?.service || 'established'})`, `TCP 연결 성공: ${host}:${port} (${trace.service?.service || 'established'})`)
      : simUI(`TCP connection failed (${trace.reason}) — ${trace.reason === 'tcp-rst' ? 'target port is closed (RST)' : 'check the path/link'}`, `TCP 연결 실패 (${trace.reason}) — ${trace.reason === 'tcp-rst' ? '대상 포트가 열려 있지 않습니다 (RST)' : '경로/링크를 확인하세요'}`);
  });
  $('.s-ntp-go', win)?.addEventListener('click', async () => {
    const out = $('.s-out', win);
    const host = $('.s-ntp-host', win).value.trim() || (state.devices.find(d => (d.type === 'server' && d.ntp?.enabled !== false) || d.ntpMaster) ? primaryIP(state.devices.find(d => (d.type === 'server' && d.ntp?.enabled !== false) || d.ntpMaster)) : '');
    if (!isValidIP(host)) { out.textContent = 'Enter an NTP server IP, or place an NTP-enabled server.'; return; }
    out.textContent = `NTP sync → ${host} (UDP/123) ...`;
    const trace = await runSignalTrace(ntpSync(state, device.id, host), `NTP ${device.label} → ${host}`);
    out.textContent = trace.success ? `NTP synchronized: stratum ${trace.stratum}, server time ${trace.serverTime}` : `NTP sync failed (${trace.reason})`;
  });
  $('.s-svc-apply', win)?.addEventListener('click', () => {
    device.web = { enabled: $('.s-web-enabled', win).checked, port: parseInt($('.s-web-port', win).value, 10) || 80 };
    device.dnsEnabled = $('.s-dns-enabled', win).checked;
    device.ntp = { enabled: $('.s-ntp-enabled', win).checked, stratum: Math.max(1, Math.min(15, parseInt($('.s-ntp-stratum', win).value, 10) || 2)) };
    autosave();
    toast('Server services applied (Web/DNS/NTP).', 'success');
  });
  $('.s-dns-rec-add', win)?.addEventListener('click', () => {
    const name = $('.s-dns-rec-name', win).value.trim().toLowerCase();
    const ip = $('.s-dns-rec-ip', win).value.trim();
    if (!name || !isValidIP(ip)) { toast('Enter a DNS name and a valid IP.', 'error'); return; }
    if (!device.dnsRecords) device.dnsRecords = {};
    device.dnsRecords[name] = ip;
    $('.s-dns-rec-list', win).textContent = Object.entries(device.dnsRecords).map(([n, v]) => `${n} → ${v}`).join(' · ');
    autosave();
    toast(`DNS record added: ${name} → ${ip}`, 'success');
  });

  // ---- PC Command Prompt (cmd) ----
  if (!isServer) {
    if (!pcSessions.has(device.id)) pcSessions.set(device.id, createPcSession());
    const pcSession = pcSessions.get(device.id);
    const pcOut = $('.pc-out', win);
    const pcPromptEl = $('.pc-prompt', win);
    const pcInput = $('.pc-input', win);
    let pcHistIdx = -1;
    const pcPrompt = () => `C:\\Users\\${device.hostname || device.label}>`;
    const pcWriter = pcOut ? makeTermWriter(pcOut) : null;
    const pcPrint = (text) => { if (pcWriter) pcWriter.print(text); };
    if (pcPromptEl) pcPromptEl.textContent = pcPrompt();
    pcPrint('Kopolio Command Prompt [KP-100]');
    pcPrint('Type "help" for supported commands. (ping shows .!!!! on the first ARP packet, like real equipment)');
    pcInput?.addEventListener('keydown', async (e) => {
      pcWriter?.toBottom();
      if (e.key === 'ArrowUp') {
        const hist = pcSession.history;
        if (hist.length) { if (pcHistIdx === -1) pcHistIdx = hist.length; pcHistIdx = Math.max(0, pcHistIdx - 1); pcInput.value = hist[pcHistIdx] || ''; e.preventDefault(); }
        return;
      }
      if (e.key === 'ArrowDown') {
        const hist = pcSession.history;
        if (pcHistIdx >= 0) { pcHistIdx++; pcInput.value = pcHistIdx >= hist.length ? '' : hist[pcHistIdx]; if (pcHistIdx >= hist.length) pcHistIdx = -1; e.preventDefault(); }
        return;
      }
      if (e.key !== 'Enter') return;
      const raw = pcInput.value;
      pcPrint(`${pcPrompt()}${raw}`);
      pcInput.value = '';
      pcHistIdx = -1;
      const res = executePcCommand(state, device, pcSession, raw);
      const meta = res.meta || {};
      if (meta.clear) { if (pcOut) pcOut.textContent = ''; }
      else if (meta.closeWindow) { win.remove(); return; }
      else {
        const info = meta.pingInfo || meta.traceInfo;
        if (info?.trace) {
          for (const line of info.prefix || []) pcPrint(line);
          $('#simPanel').classList.remove('hidden');
          populateSim(info.trace, `${device.label} → ${info.dstIP || ''}`);
          // ping은 시도 하나씩: 재생 → Reply 줄 찍기 반복
          const attemptCount = meta.pingInfo && info.trace.attempts?.length ? info.trace.attempts.length : 0;
          const seqEligible = attemptCount >= 2 && !simMode && Array.isArray(info.suffix) && info.suffix.length > attemptCount + 1;
          if (seqEligible) pcPrint(info.suffix[0] || '');
          const sequential = seqEligible
            ? await playPingSequential(info, async (i) => { pcPrint(info.suffix[1 + i] || ''); })
            : false;
          if (sequential) {
            for (const line of info.suffix.slice(1 + attemptCount)) pcPrint(line);
          } else {
            if (!simMode) await playSim(); else logSim('  (Simulation mode — press Play in the panel)', 'warn');
            for (const line of info.suffix || []) pcPrint(line);
          }
        } else if (res.output) pcPrint(res.output);
      }
      if (pcPromptEl) pcPromptEl.textContent = pcPrompt();
      renderAll();
      autosave();
    });
    bindClickFocus(win, pcInput, () => $('.win-tabs button.active', win)?.dataset.tab === 'cmd');

    // ---- PC Web Browser ----
    const bView = $('.b-view', win);
    const bStatus = $('.b-status', win);
    const bAddr = $('.b-addr', win);
    async function browse(urlText) {
      let rawUrl = String(urlText || '').trim();
      if (!rawUrl) return;
      if (!/^https?:\/\//i.test(rawUrl)) rawUrl = `http://${rawUrl}`;
      let parsed;
      try { parsed = new URL(rawUrl); } catch { if (bStatus) bStatus.textContent = `Invalid address: ${urlText}`; return; }
      let host = parsed.hostname;
      let port = parsed.port ? Number(parsed.port) : 80;
      let path = `${parsed.pathname || '/'}${parsed.search || ''}`;
      if (bAddr) bAddr.value = rawUrl;
      // 이름이면 DNS로 해석
      if (!isValidIP(host)) {
        const byLabel = state.devices.find(d => d.label.toLowerCase() === host.toLowerCase() || (d.hostname || '').toLowerCase() === host.toLowerCase());
        if (byLabel && byLabel.type === 'server') host = primaryIP(byLabel);
        else {
          const dnsSrv = state.devices.find(d => d.type === 'server' && d.dnsEnabled !== false);
          if (!dnsSrv) { if (bStatus) bStatus.textContent = `Cannot resolve '${host}' — no DNS server.`; return; }
          if (bStatus) bStatus.textContent = `Resolving ${host} via DNS ${primaryIP(dnsSrv)} ...`;
          const dnsRes = await runSignalTrace(dnsQuery(state, device.id, primaryIP(dnsSrv), host), `DNS ${host}`);
          if (!dnsRes.success || !dnsRes.answerIp) { if (bStatus) bStatus.textContent = `DNS lookup failed for ${host} (${dnsRes.reason}).`; if (bView) bView.textContent = 'DNS lookup failed.'; return; }
          host = dnsRes.answerIp;
        }
      }
      if (bStatus) bStatus.textContent = `GET http://${host}:${port}${path} ...`;
      const trace = await runSignalTrace(httpGet(state, device.id, host, path, 49152, port), `HTTP GET ${host}${path}`);
      if (!trace.success) { if (bStatus) bStatus.textContent = `Connection failed (${trace.reason}) to ${host}:${port}`; if (bView) bView.textContent = `Failed to connect to ${host}:${port} (${trace.reason}).`; return; }
      if (bStatus) bStatus.textContent = `HTTP ${trace.status} — ${host}:${port}${path}`;
      const bodyText = trace.responseBody || '';
      const bodyHtml = (bodyText.match(/<body>([\s\S]*)<\/body>/i)?.[1] || bodyText.replace(/^HTTP[^\r]*\r\n\r\n/, ''));
      if (bView) {
        const safe = bodyHtml.replace(/<script[\s\S]*?<\/script>/gi, '').replace(/<a\s+[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi, (_m, href, txt) => `<button class="b-link" data-href="${esc(href)}" style="background:none;border:none;color:#2563eb;text-decoration:underline;cursor:pointer;padding:0;font:inherit">${txt}</button>`);
        bView.innerHTML = safe || '(empty response)';
        bView.querySelectorAll('.b-link').forEach(btn => btn.addEventListener('click', () => {
          const href = btn.dataset.href || '/';
          const next = href.startsWith('http') ? href : `http://${host}:${port}${href.startsWith('/') ? href : '/' + href}`;
          browse(next);
        }));
      }
    }
    $('.b-go', win)?.addEventListener('click', () => browse(bAddr?.value));
    bAddr?.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); browse(bAddr.value); } });
  }
}

// ---- Switch 윈도우 = NetOS CLI (KS-3000) ----
function openSwitchWindow(device) {
  openCliWindow(device);
}

function openDeviceWindow(device) {
  if (!device) return;
  if (device.type === 'router' || device.type === 'l3switch') openCliWindow(device);
  else if (device.type === 'switch') openSwitchWindow(device);
  else openEndpointWindow(device);
}

// ---------------- 캔버스 상호작용 ----------------
let drag = null; // {kind:'device'|'pan'|'text', ...}
let lastClick = { key: null, x: 0, y: 0, time: 0 };

function tryCapture(e) {
  try { svg.setPointerCapture(e.pointerId); } catch { /* 합성 포인터 등에서는 무시 */ }
}

// DOM을 교체하지 않고 선택 클래스만 갱신 (더블클릭 타깃 노드 보존이 중요)
function refreshSelectionClasses() {
  $$('[data-device-id]').forEach(el => {
    const id = el.dataset.deviceId;
    el.classList.toggle('selected', selected.deviceId === id || multiSelected.has(id));
    el.classList.toggle('connect-pending', connectPendingId === id || pingPendingId === id);
  });
  $$('[data-text-id]').forEach(el => {
    el.classList.toggle('selected', selected.textId === el.dataset.textId);
  });
}

// 디바이스 이름 변경 (라벨 클릭 / F2) — 캔버스 위 인라인 입력
let renameInputEl = null;
function closeRenameEditor() {
  renameInputEl?.remove();
  renameInputEl = null;
}
function openRenameEditor(device) {
  if (!device) return;
  closeRenameEditor();
  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'rename-input';
  input.value = device.label;
  input.setAttribute('aria-label', simUI('Rename device', '장비 이름 변경'));
  const sx = device.x * view.k + view.x;
  const sy = (device.y + 46) * view.k + view.y;
  input.style.left = `${sx}px`;
  input.style.top = `${sy}px`;
  canvasWrap.appendChild(input);
  renameInputEl = input;
  input.focus();
  input.select();
  let done = false;
  const commit = (apply) => {
    if (done) return;
    done = true;
    const val = input.value.trim();
    input.remove();
    if (renameInputEl === input) renameInputEl = null;
    if (apply && val && val !== device.label) {
      snapshotUndo();
      device.label = val;
      device.hostname = val;
      renderAll();
      autosave();
    }
  };
  input.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Enter') commit(true);
    else if (e.key === 'Escape') commit(false);
  });
  const openedAt = Date.now();
  input.addEventListener('blur', () => {
    // 여는 클릭의 기본 포커스 동작으로 생긴 blur는 무시하고 다시 포커스
    if (Date.now() - openedAt < 300) {
      setTimeout(() => { if (document.contains(input)) { input.focus(); input.select(); } }, 0);
      return;
    }
    commit(true);
  });
  input.addEventListener('pointerdown', (e) => e.stopPropagation());
}

function isManualDoubleClick(key, e) {
  const now = Date.now();
  const dbl = lastClick.key === key && now - lastClick.time < 500 && Math.hypot(e.clientX - lastClick.x, e.clientY - lastClick.y) < 8;
  lastClick = { key, x: e.clientX, y: e.clientY, time: now };
  return dbl;
}

svg.addEventListener('pointerdown', (e) => {
  try { window.getSelection()?.removeAllRanges(); } catch { /* 무시 */ }
  const world = svgPoint(e.clientX, e.clientY);

  // 배치 모드
  if (toolMode === 'add' && pendingAddType) {
    if (pendingAddType === 'text') {
      const note = createTextNote(world.x, world.y);
      setTool('select');
      openTextEditor(note.id);
      return;
    }
    placeDevice(pendingAddType, world.x, world.y);
    setTool('select');
    return;
  }

  const textEl = e.target.closest?.('[data-text-id]');
  const devEl = e.target.closest?.('[data-device-id]');
  const linkEl = e.target.closest?.('[data-link-id]');

  // 팬 (가운데 버튼 / 스페이스 / Move 도구)
  if (e.button === 1 || spaceDown || toolMode === 'pan') {
    drag = { kind: 'pan', startClientX: e.clientX, startClientY: e.clientY, startViewX: view.x, startViewY: view.y };
    svg.classList.add('panning');
    tryCapture(e);
    return;
  }
  if (e.button !== 0) return;

  if (textEl) {
    const tid = textEl.dataset.textId;
    if (toolMode === 'delete') { deleteTextById(tid); return; }
    if (toolMode === 'connect' || toolMode === 'ping') return;
    multiSelected.clear();
    selected = { deviceId: null, linkId: null, textId: tid };
    const note = getTextNote(state, tid);
    if (note && isManualDoubleClick(`text:${tid}`, e)) { openTextEditor(tid); return; }
    drag = {
      kind: 'text', id: tid, moved: false, snapped: false,
      startWorldX: world.x, startWorldY: world.y,
      origX: note?.x || 0, origY: note?.y || 0,
    };
    tryCapture(e);
    refreshSelectionClasses();
    updateStatus();
    return;
  }

  if (devEl) {
    const id = devEl.dataset.deviceId;
    if (toolMode === 'delete') {
      deleteDeviceById(id);
      return;
    }
    if (toolMode === 'connect') { handleConnectClick(id); return; }
    if (toolMode === 'ping') { handlePingClick(id); return; }
    // 이름 라벨 클릭 → 이름 변경 (드래그 시작 안 함)
    // preventDefault 필수: 브라우저 기본 포커스 이동이 새 입력창을 즉시 blur시켜 닫아버림
    if (toolMode === 'select' && e.target.closest?.('.device-label')) {
      e.preventDefault();
      const devForRename = getDevice(state, id);
      if (devForRename) {
        if (!multiSelected.has(id)) { multiSelected.clear(); multiSelected.add(id); }
        selected = { deviceId: id, linkId: null };
        refreshSelectionClasses();
        updateStatus();
        openRenameEditor(devForRename);
        return;
      }
    }
    // select: 드래그 시작 (DOM 교체 없이 선택 클래스만 갱신해 더블클릭 타깃 보존)
    // Shift+클릭 = 다중 선택 토글 / 그룹 멤버 클릭 = 그룹 유지한 채 드래그
    if (e.shiftKey) {
      if (multiSelected.has(id)) {
        multiSelected.delete(id);
        if (selected.deviceId === id) selected = { deviceId: [...multiSelected][0] || null, linkId: null };
        refreshSelectionClasses(); updateStatus();
        if (!multiSelected.has(id) && selected.deviceId !== id) return;
      } else {
        multiSelected.add(id);
        selected = { deviceId: id, linkId: null };
      }
    } else if (!multiSelected.has(id)) {
      multiSelected.clear();
      multiSelected.add(id);
      selected = { deviceId: id, linkId: null };
    } else {
      selected = { deviceId: id, linkId: null };
    }
    const dev = getDevice(state, id);
    if (dev && !e.shiftKey && isManualDoubleClick(`dev:${id}`, e)) { openDeviceWindow(dev); return; }
    drag = {
      kind: 'device', id, moved: false, snapped: false,
      startWorldX: world.x, startWorldY: world.y,
      origX: dev?.x || 0, origY: dev?.y || 0,
      group: [...multiSelected].map(gid => {
        const gd = getDevice(state, gid);
        return gd ? { id: gid, origX: gd.x, origY: gd.y } : null;
      }).filter(Boolean),
    };
    tryCapture(e);
    refreshSelectionClasses();
    updateStatus();
    return;
  }

  if (linkEl) {
    const id = linkEl.dataset.linkId;
    if (toolMode === 'delete') { deleteLinkById(id); return; }
    multiSelected.clear();
    selected = { deviceId: null, linkId: id };
    renderAll();
    updateStatus();
    return;
  }

  // 빈 캔버스: 클릭 = 선택 해제 / 드래그 = 범위 선택(러버밴드), Shift+드래그 = 기존 선택에 추가
  if (toolMode === 'connect' || toolMode === 'ping') {
    selected = { deviceId: null, linkId: null };
    setTool(toolMode);
    renderAll();
    return;
  }
  if (toolMode === 'delete') return;
  drag = {
    kind: 'rubber', moved: false, el: null, shift: e.shiftKey,
    startWorldX: world.x, startWorldY: world.y, curX: world.x, curY: world.y,
  };
  tryCapture(e);
});

svg.addEventListener('pointermove', (e) => {
  if (!drag) return;
  if (drag.kind === 'pan') {
    view.x = drag.startViewX + (e.clientX - drag.startClientX);
    view.y = drag.startViewY + (e.clientY - drag.startClientY);
    applyView();
    return;
  }
  if (drag.kind === 'rubber') {
    const world = svgPoint(e.clientX, e.clientY);
    drag.curX = world.x; drag.curY = world.y;
    if (!drag.moved && Math.hypot(world.x - drag.startWorldX, world.y - drag.startWorldY) * view.k > 4) {
      drag.moved = true;
      drag.el = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
      drag.el.setAttribute('class', 'rubber-band');
      viewport.appendChild(drag.el);
    }
    if (drag.moved && drag.el) {
      drag.el.setAttribute('x', Math.min(drag.startWorldX, world.x));
      drag.el.setAttribute('y', Math.min(drag.startWorldY, world.y));
      drag.el.setAttribute('width', Math.abs(world.x - drag.startWorldX));
      drag.el.setAttribute('height', Math.abs(world.y - drag.startWorldY));
    }
    return;
  }
  if (drag.kind === 'device' || drag.kind === 'text') {
    const world = svgPoint(e.clientX, e.clientY);
    const dx = world.x - drag.startWorldX, dy = world.y - drag.startWorldY;
    if (!drag.moved && Math.hypot(dx, dy) * view.k > 3) {
      drag.moved = true;
      if (!drag.snapped) { snapshotUndo(); drag.snapped = true; }
    }
    if (drag.moved) {
      if (drag.kind === 'device') {
        const dev = getDevice(state, drag.id);
        if (dev) {
          const nx = snapVal(drag.origX + dx);
          const ny = snapVal(drag.origY + dy);
          const gdx = nx - drag.origX, gdy = ny - drag.origY;
          dev.x = nx; dev.y = ny;
          // 그룹 드래그: 선택된 장비 전부를 같은 델타로 이동
          if (drag.group?.length > 1) {
            for (const m of drag.group) {
              if (m.id === drag.id) continue;
              const gd = getDevice(state, m.id);
              if (gd) { gd.x = m.origX + gdx; gd.y = m.origY + gdy; }
            }
          }
          renderLinks();
          renderDevices();
        }
      } else {
        const note = getTextNote(state, drag.id);
        if (note) {
          note.x = snapVal(drag.origX + dx);
          note.y = snapVal(drag.origY + dy);
          renderTexts();
        }
      }
    }
  }
});

svg.addEventListener('pointerup', () => {
  if (drag?.kind === 'rubber') {
    const wasMoved = drag.moved;
    const shift = drag.shift;
    if (drag.el) drag.el.remove();
    if (wasMoved) {
      const x1 = Math.min(drag.startWorldX, drag.curX), x2 = Math.max(drag.startWorldX, drag.curX);
      const y1 = Math.min(drag.startWorldY, drag.curY), y2 = Math.max(drag.startWorldY, drag.curY);
      const inside = state.devices.filter(d => d.x >= x1 && d.x <= x2 && d.y >= y1 && d.y <= y2).map(d => d.id);
      if (!shift) multiSelected.clear();
      for (const id of inside) multiSelected.add(id);
      selected = { deviceId: inside[0] || [...multiSelected][0] || null, linkId: null };
    } else if (!shift) {
      multiSelected.clear();
      selected = { deviceId: null, linkId: null };
    }
    drag = null;
    svg.classList.remove('panning');
    renderAll();
    updateStatus();
    return;
  }
  if ((drag?.kind === 'device' || drag?.kind === 'text') && drag.moved) autosave();
  drag = null;
  svg.classList.remove('panning');
});
svg.addEventListener('pointercancel', () => { drag?.el?.remove?.(); drag = null; svg.classList.remove('panning'); });

svg.addEventListener('dblclick', (e) => {
  const textEl = e.target.closest?.('[data-text-id]');
  if (textEl) { openTextEditor(textEl.dataset.textId); return; }
  const devEl = e.target.closest?.('[data-device-id]');
  if (devEl) {
    const dev = getDevice(state, devEl.dataset.deviceId);
    if (dev) openDeviceWindow(dev);
  }
});

svg.addEventListener('wheel', (e) => {
  e.preventDefault();
  zoomAt(e.clientX, e.clientY, e.deltaY < 0 ? 1.1 : 0.9);
}, { passive: false });

svg.addEventListener('contextmenu', (e) => e.preventDefault());

// ---------------- 텍스트 노트 ----------------
let editingTextId = null;
function createTextNote(x, y, text = '텍스트를 입력하세요') {
  snapshotUndo();
  if (!Array.isArray(state.texts)) state.texts = [];
  const note = { id: uid('text-'), x: snapVal(x), y: snapVal(y), text };
  state.texts.push(note);
  selected = { deviceId: null, linkId: null, textId: note.id };
  renderAll();
  autosave();
  return note;
}
function deleteTextById(id) {
  const note = getTextNote(state, id);
  if (!note) return;
  snapshotUndo();
  state.texts = (state.texts || []).filter(t => t.id !== id);
  if (selected.textId === id) selected.textId = null;
  renderAll();
  autosave();
  toast('텍스트 노트가 삭제됨');
}
function openTextEditor(id) {
  const note = getTextNote(state, id);
  if (!note) return;
  editingTextId = id;
  $('#textEditorInput').value = note.text || '';
  $('#textEditorModalBg').classList.add('show');
  setTimeout(() => { $('#textEditorInput').focus(); $('#textEditorInput').select(); }, 40);
}
function closeTextEditor() {
  $('#textEditorModalBg').classList.remove('show');
  editingTextId = null;
}
$('#textEditorSave')?.addEventListener('click', () => {
  const note = editingTextId ? getTextNote(state, editingTextId) : null;
  if (note) {
    snapshotUndo();
    note.text = $('#textEditorInput').value;
    renderAll();
    autosave();
    toast('텍스트 노트 저장됨', 'success');
  }
  closeTextEditor();
});
$('#textEditorCancel')?.addEventListener('click', closeTextEditor);
$('#textEditorClose')?.addEventListener('click', closeTextEditor);
$('#textEditorDelete')?.addEventListener('click', () => {
  const id = editingTextId;
  closeTextEditor();
  if (id) deleteTextById(id);
});
$('#textEditorModalBg')?.addEventListener('pointerdown', (e) => { if (e.target === e.currentTarget) closeTextEditor(); });

// ---------------- 삭제 / 실행취소 ----------------
function deleteDeviceById(id) {
  const dev = getDevice(state, id);
  if (!dev) return;
  snapshotUndo();
  removeDevice(state, id);
  closeWindowFor(id);
  sessions.delete(id);
  pcSessions.delete(id);
  multiSelected.delete(id);
  if (selected.deviceId === id) selected.deviceId = null;
  resetSim();
  renderAll();
  autosave();
  toast(`${dev.label} 삭제됨`);
}
function deleteLinkById(id) {
  snapshotUndo();
  removeLink(state, id);
  if (selected.linkId === id) selected.linkId = null;
  resetSim();
  renderAll();
  autosave();
  toast('링크 삭제됨');
}
function deleteSelected() {
  if (selected.textId) deleteTextById(selected.textId);
  else if (multiSelected.size > 1 && selected.deviceId) {
    const ids = [...multiSelected];
    snapshotUndo();
    let lastLabel = '';
    for (const id of ids) {
      const dev = getDevice(state, id);
      if (dev) lastLabel = dev.label;
      removeDevice(state, id);
      closeWindowFor(id);
      sessions.delete(id);
      pcSessions.delete(id);
    }
    multiSelected.clear();
    selected = { deviceId: null, linkId: null };
    resetSim();
    renderAll();
    autosave();
    toast(currentLang === 'ko' ? `${ids.length}개 장비 삭제됨` : `${ids.length} devices deleted`);
  }
  else if (selected.deviceId) deleteDeviceById(selected.deviceId);
  else if (selected.linkId) deleteLinkById(selected.linkId);
  else toast('삭제할 항목을 먼저 선택하세요.', 'error');
}
function undo() {
  const prev = undoStack.pop();
  if (!prev) { toast('실행 취소할 작업이 없습니다.', 'error'); return; }
  state = validateState(JSON.parse(prev));
  // 사라진 디바이스의 윈도우/세션 정리
  const ids = new Set(state.devices.map(d => d.id));
  $$('.win', windowsLayer).forEach(w => { if (!ids.has(w.dataset.deviceId)) w.remove(); });
  for (const key of [...sessions.keys()]) if (!ids.has(key)) sessions.delete(key);
  multiSelected.clear();
  selected = { deviceId: null, linkId: null };
  resetSim();
  renderAll();
  autosave();
  toast('실행 취소됨');
}

// ---------------- 토폴로지 로드 ----------------
function loadState(newState, label) {
  if (state?.devices?.length && !confirm('Discard the current topology and load the new one?\n(You can restore it with Undo.)')) return;
  snapshotUndo();
  $$('.win', windowsLayer).forEach(w => w.remove());
  sessions.clear();
  pcSessions.clear();
  multiSelected.clear();
  selected = { deviceId: null, linkId: null };
  state = newState;
  resetSim();
  renderAll();
  fitView();
  autosave();
  if (label) toast(label, 'success');
}

function saveToFile() {
  const blob = new Blob([serializeState(state)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `${(state.name || 'topology').replace(/[^\w\-가-힣 ]+/g, '_')}.kopolio.json`;
  a.click();
  URL.revokeObjectURL(url);
  toast('토폴로지 파일을 저장했습니다.', 'success');
}

// ---------------- 액션 디스패처 ----------------
function handleAction(action) {
  switch (action) {
    case 'new-empty':
      loadState(createEmptyState(), 'New empty topology — place devices from the palette.');
      break;
    case 'load-static': loadState(buildStaticLab(), 'Static Routing 랩을 불러왔습니다. PC0에서 PC1로 ping 해보세요.'); break;
    case 'load-rip': loadState(buildRipLab(), 'RIP 랩을 불러왔습니다. 라우터 CLI에서 show ip route 로 R 경로를 확인하세요.'); break;
    case 'load-ospf': loadState(buildOspfLab(), 'OSPF 랩을 불러왔습니다. 라우터 CLI에서 show ip route 로 O 경로를 확인하세요.'); break;
    case 'load-eigrp': loadState(buildEigrpLab(), 'EIGRP 랩을 불러왔습니다. show ip route 로 D 경로를 확인하세요.'); break;
    case 'load-bgp': loadState(buildBgpLab(), 'BGP 랩을 불러왔습니다. show ip bgp 로 B 경로를 확인하세요.'); break;
    case 'load-nat': loadState(buildNatLab(), 'PAT NAT 랩을 불러왔습니다. PC0에서 PC1로 ping 하면 R1에서 출발지가 공인 IP로 변환됩니다. show ip nat translations 확인'); break;
    case 'load-vlan': loadState(buildVlanLab(), 'VLAN/Trunk 랩을 불러왔습니다. 같은 VLAN(PC0↔PC1)은 ping 성공, 다른 VLAN(PC0↔PC2)은 실패합니다. 스위치 더블클릭으로 CLI 확인'); break;
    case 'load-l3': loadState(buildL3Lab(), 'L3 Switch 랩을 불러왔습니다. PC0↔PC1 Inter-VLAN, PC0→PC2 원격망 ping을 확인하세요.'); break;
    case 'load-dhcp-relay': loadState(buildDhcpRelayLab(), 'DHCP Relay 랩을 불러왔습니다. PC0 Services 탭에서 DHCP로 IP 받기를 실행하세요.'); break;
    case 'load-acl': loadState(buildAclLab(), 'ACL 랩을 불러왔습니다. PC0→PC1 ping이 ACL에 차단되는 것을 확인하세요.'); break;
    case 'load-stp': loadState(buildStpLab(), 'STP 이중화 랩을 불러왔습니다. 스위치 CLI show spanning-tree로 blocking 포트를 확인하세요.'); break;
    case 'load-rstp': loadState(buildRstpLab(), currentLang === 'ko' ? 'RSTP 랩을 불러왔습니다. 스위치 CLI show spanning-tree mode rstp 로 discarding 포트(주황 링크)를 확인하세요.' : 'RSTP lab loaded. Run show spanning-tree mode rstp to check the discarding port (orange link).'); break;
    case 'open-tests': openTestsModal(); break;
    case 'load-empty': loadState(buildEmptyLab(), '빈 랩을 불러왔습니다.'); break;
    case 'open-file': $('#fileInput').click(); break;
    case 'save-file': saveToFile(); break;
    case 'undo': undo(); break;
    case 'delete-selected': deleteSelected(); break;
    case 'clear-all':
      if (!confirm('Delete the entire topology?')) return;
      snapshotUndo();
      state.devices = []; state.links = [];
      state.counters = { pc: 0, router: 0, switch: 0, server: 0 };
      $$('.win', windowsLayer).forEach(w => w.remove());
      sessions.clear();
      pcSessions.clear();
      multiSelected.clear();
      selected = { deviceId: null, linkId: null };
      resetSim(); renderAll(); autosave();
      toast('토폴로지를 비웠습니다.');
      break;
    case 'zoom-in': zoomCenter(1.2); break;
    case 'zoom-out': zoomCenter(1 / 1.2); break;
    case 'zoom-fit': fitView(); break;
    case 'toggle-grid': showGrid = !showGrid; applyView(); toast(showGrid ? '그리드 켜짐' : '그리드 꺼짐'); break;
    case 'toggle-snap': snapOn = !snapOn; toast(snapOn ? '격자 스냅 켜짐' : '격자 스냅 꺼짐'); break;
    case 'toggle-sim': $('#simPanel').classList.toggle('hidden'); break;
    case 'toggle-fullscreen':
      if (document.fullscreenElement) document.exitFullscreen();
      else document.documentElement.requestFullscreen?.();
      break;
    case 'tool-ping': setTool('ping'); break;
    case 'tool-select': setTool('select'); break;
    case 'tool-pan': setTool('pan'); break;
    case 'tool-delete': setTool('delete'); break;
    case 'show-help': showHelp(false); break;
    case 'show-about': showHelp(true); break;
  }
}

document.addEventListener('click', (e) => {
  const el = e.target.closest?.('[data-action]');
  if (el) {
    handleAction(el.dataset.action);
    closeAllMenus();
    return;
  }
  const toolBtn = e.target.closest?.('#toolbar [data-tool]');
  if (toolBtn) { setTool(toolBtn.dataset.tool); return; }
});

// 메뉴 드롭다운
function closeAllMenus() {
  $$('.dropdown').forEach(d => d.classList.remove('show'));
  $$('.menu-btn').forEach(b => b.classList.remove('open'));
}
$$('.menu-btn').forEach(btn => {
  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    const dd = $(`#menu-${btn.dataset.menu}`);
    const willOpen = !dd.classList.contains('show');
    closeAllMenus();
    if (willOpen) { dd.classList.add('show'); btn.classList.add('open'); }
  });
});
$('#menubar').addEventListener('pointerdown', (e) => e.stopPropagation());
document.addEventListener('pointerdown', (e) => {
  if (!e.target.closest?.('#menubar')) closeAllMenus();
});

// 파일 열기
$('#fileInput').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  try {
    const text = await file.text();
    const parsed = validateState(JSON.parse(text));
    if (!parsed) throw new Error('형식 오류');
    loadState(parsed, `불러옴: ${file.name}`);
  } catch {
    toast('열기에 실패했습니다. Kopolio에서 저장한 .kopolio.json 파일이 맞는지 확인하세요.', 'error');
  }
});

// 줌 버튼
$('#zoomInBtn').addEventListener('click', () => zoomCenter(1.2));
$('#zoomOutBtn').addEventListener('click', () => zoomCenter(1 / 1.2));
$('#zoomFitBtn').addEventListener('click', () => fitView());

// ---------------- 도구 팔레트 ----------------
$$('#toolbar [data-tool]').forEach(b => {
  b.addEventListener('click', () => setTool(b.dataset.tool));
});

let paletteDrag = null; // {type, startX, startY, moved}
let suppressPaletteClick = false;
$$('#palette [data-add]').forEach(item => {
  const type = item.dataset.add;
  item.addEventListener('pointerdown', (e) => {
    paletteDrag = { type, startX: e.clientX, startY: e.clientY, moved: false };
  });
  item.addEventListener('click', () => {
    if (suppressPaletteClick) return;
    if (toolMode === 'add' && pendingAddType === type) setTool('select');
    else {
      setTool('add', { type });
      const names = { pc: 'PC', router: 'Router KR-1000', switch: 'Switch KS-3000', l3switch: 'L3 Switch KS-9000', server: 'Server', text: '텍스트 노트' };
      toast(`${names[type] || type} 배치 모드 — 캔버스를 클릭하세요`);
    }
  });
});
$$('#palette [data-cable]').forEach(item => {
  item.addEventListener('click', () => {
    cableType = item.dataset.cable;
    setTool('connect');
    const names = { straight: 'Copper Straight-Through', cross: 'Copper Cross-Over', fiber: 'Fiber' };
    toast(`${names[cableType]} 선택 — 연결할 디바이스 두 개를 차례로 클릭하세요`);
  });
});

document.addEventListener('pointermove', (e) => {
  if (!paletteDrag) return;
  const dist = Math.hypot(e.clientX - paletteDrag.startX, e.clientY - paletteDrag.startY);
  if (dist > 6) paletteDrag.moved = true;
  if (paletteDrag.moved) {
    const ghost = $('#ghostDevice');
    const icons = { pc: 'PC', router: 'KR-1000', switch: 'KS-3000', l3switch: 'KS-9000', server: 'SERVER', text: 'NOTE' };
    ghost.textContent = icons[paletteDrag.type] || '•';
    ghost.style.display = 'block';
    ghost.style.left = `${e.clientX + 12}px`;
    ghost.style.top = `${e.clientY + 12}px`;
  }
});
document.addEventListener('pointerup', (e) => {
  if (!paletteDrag) return;
  const pd = paletteDrag;
  paletteDrag = null;
  $('#ghostDevice').style.display = 'none';
  if (pd.moved) {
    suppressPaletteClick = true;
    setTimeout(() => { suppressPaletteClick = false; }, 60);
    const rect = canvasWrap.getBoundingClientRect();
    if (e.clientX >= rect.left && e.clientX <= rect.right && e.clientY >= rect.top && e.clientY <= rect.bottom) {
      const world = svgPoint(e.clientX, e.clientY);
      if (pd.type === 'text') {
        const note = createTextNote(world.x, world.y);
        setTool('select');
        openTextEditor(note.id);
      } else {
        placeDevice(pd.type, world.x, world.y);
        setTool('select');
      }
    }
  }
});

// ---------------- 키보드 ----------------
document.addEventListener('keydown', (e) => {
  const tag = e.target?.tagName;
  const typing = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
  if (e.code === 'Space' && !typing) {
    spaceDown = true;
    svg.classList.add('panning');
    e.preventDefault();
    return;
  }
  if (typing) return;
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') { e.preventDefault(); undo(); }
  else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') { e.preventDefault(); saveToFile(); }
  else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'n') { e.preventDefault(); handleAction('new-empty'); }
  else if (e.key === 'F2') {
    if (selected.deviceId) {
      e.preventDefault();
      const d = getDevice(state, selected.deviceId);
      if (d) openRenameEditor(d);
    }
  }
  else if (e.key === 'Delete' || e.key === 'Backspace') { e.preventDefault(); deleteSelected(); }
  else if (e.key === 'Escape') { setTool('select'); closeIfaceModal(null); hideHelp(); closeTextEditor(); closeTestsModal(); }
  else if (e.key === '+' || e.key === '=') zoomCenter(1.2);
  else if (e.key === '-') zoomCenter(1 / 1.2);
  else if (e.key === '0') fitView();
  else if (e.key.toLowerCase() === 'v') setTool('select');
  else if (e.key.toLowerCase() === 'h') setTool('pan');
  else if (e.key.toLowerCase() === 'p') setTool('ping');
  else if (e.key.toLowerCase() === 'd') setTool('delete');
});
document.addEventListener('keyup', (e) => {
  if (e.code === 'Space') { spaceDown = false; if (!drag) svg.classList.remove('panning'); }
});

// ---------------- 도움말 ----------------
function showHelp(about) {
  $('#helpTitle').textContent = about
    ? (currentLang === 'ko' ? 'Kopolio에 대해' : 'About Kopolio')
    : (currentLang === 'ko' ? 'NetOS 명령어 / 사용법' : 'NetOS commands / usage');
  $('#helpBody').innerHTML = about ? `
    <h3 style="margin-top:0;display:flex;align-items:center;gap:10px"><img src="assets/logo.svg" width="38" height="38" alt="Kopolio 로고"> Kopoli<span style="color:#4f46e5">o</span> — Network Simulator</h3>
    <p>Kopolio는 웹에서 바로 실행되는 네트워크 토폴로지 시뮬레이터입니다.
    핵심은 Kopolio NetOS CLI 엔진과 홉바이홉 신호 전파 시뮬레이션입니다.</p>
    <table>
      <tr><th style="width:150px">엔진 아키텍처</th><td>신호 엔진(<code>js/sim/core.js</code>) + 디바이스 핸들러 레지스트리(<code>js/sim/registry.js</code>) + 라우팅 엔진(<code>js/routing.js</code>) + CLI(<code>js/cli.js</code>)로 분리. 새 장비는 핸들러 등록만으로 확장합니다.</td></tr>
      <tr><th>신호 분류</th><td>모든 신호는 L1 Carrier / L2 Ethernet·ARP / L3 IP·ICMP·NAT / L4 TCP·UDP / App DHCP·DNS·HTTP로 분류되어 이벤트 목록·인스펙터에 표시되고 필터링됩니다.</td></tr>
      <tr><th>포워딩</th><td>ARP 브로드캐스트 해결 → 스위치 MAC 학습/플러딩 → 라우터(ACL·NAT·라우팅·TTL) → … → 목적지. TCP 3-way handshake, DHCP 4-way, DNS, HTTP GET까지 신호로 추적합니다.</td></tr>
      <tr><th>CLI</th><td>User EXEC → Privileged → Global → Interface/Router/Line 서브모드, <code>?</code> 도움말, NetOS 스타일 오류 메시지, <code>show</code> 계열, <code>do</code> 명령 지원.</td></tr>
      <tr><th>Simulation</th><td>상단 Simulation 버튼을 켜면 ping이 이벤트 목록으로 생성되고, Play/Step으로 봉투 패킷이 링크를 따라 이동합니다.</td></tr>
    </table>
    <p>Kopolio는 학습용 시뮬레이터이며 실제 네트워크 장비와의 1:1 하드웨어 호환을 보장하지 않습니다.</p>` : `
    <h3 style="margin-top:0">1. 토폴로지 만들기</h3>
    <p>왼쪽 팔레트에서 디바이스를 <b>드래그</b>하거나 <b>클릭 후 캔버스 클릭</b>으로 배치합니다.
    케이블(Copper Straight / Cross-Over / Fiber)을 고른 뒤 디바이스 두 개를 차례로 클릭하면 연결됩니다.
    라우터에서는 연결할 인터페이스(Gi0/0 등)를 선택하는 창이 뜹니다.</p>
    <h3>2. 라우터 설정 (더블클릭 → CLI)</h3>
    <table>
      <tr><th style="width:270px">명령</th><th>설명</th></tr>
      <tr><td><code>enable</code> → <code>conf t</code></td><td>Privileged EXEC → Global Configuration</td></tr>
      <tr><td><code>hostname R1</code></td><td>호스트명 변경 (프롬프트·레이블에 반영)</td></tr>
      <tr><td><code>interface gi0/0</code></td><td>인터페이스 모드 (<code>GigabitEthernet0/0</code>도 가능)</td></tr>
      <tr><td><code>ip address 192.168.1.1 255.255.255.0</code></td><td>인터페이스 IP/마스크 (4번째 오옥텟·마스크 검증)</td></tr>
      <tr><td><code>no shutdown</code> / <code>shutdown</code></td><td>인터페이스 활성화/비활성화 — 링크 색이 빨간 점선 ↔ 초록으로 바뀜</td></tr>
      <tr><td><code>ip route 192.168.2.0 255.255.255.0 10.0.0.2</code></td><td>Global 모드 정적 경로. <code>no ip route ...</code> 로 삭제</td></tr>
      <tr><td><code>router rip</code> → <code>network 192.168.1.0</code></td><td>RIP 활성화 + 네트워크 선언. <code>version 2</code>, <code>no auto-summary</code></td></tr>
      <tr><td><code>router ospf 1</code> → <code>network 192.168.1.0 0.0.0.255 area 0</code></td><td>OSPF 활성화. <code>router-id 1.1.1.1</code></td></tr>
      <tr><td><code>exit</code> / <code>end</code></td><td>상위 모드로 / Privileged로 바로 복귀</td></tr>
    </table>
    <h3>3. 확인 명령</h3>
    <table>
      <tr><th style="width:270px">명령</th><th>설명</th></tr>
      <tr><td><code>show ip interface brief</code></td><td>인터페이스 IP·Status·Protocol 요약 (약어 <code>sh ip int br</code> 스타일도 부분 지원)</td></tr>
      <tr><td><code>show ip route</code></td><td>C/L/S/R/O 코드와 함께 라우팅 테이블 출력 — RIP·OSPF 경로가 자동 계산됨</td></tr>
      <tr><td><code>show running-config</code></td><td>현재 설정 전체 (interface·ip route·router rip/ospf)</td></tr>
      <tr><td><code>show startup-config</code></td><td>저장된 설정. <code>copy running-config startup-config</code> 또는 <code>write memory</code>로 저장</td></tr>
      <tr><td><code>show interfaces</code> · <code>show arp</code> · <code>show version</code></td><td>상세 상태 / ARP 테이블 / 버전 정보</td></tr>
      <tr><td><code>ping 192.168.2.10</code> · <code>traceroute 192.168.2.10</code></td><td>ICMP 왕복 검사 / TTL 증가식 경로 추적 — 패킷 봉투가 화면에 이동 (첫 패킷은 ARP 캐시가 없어 . 로 떨어지는 PT 동작 포함, 두 번째 ping부터 전부 !)</td></tr>
    </table>
    <h3>4. 프로토콜·ACL·NAT 명령</h3>
    <table>
      <tr><th style="width:330px">명령</th><th>설명</th></tr>
      <tr><td><code>router eigrp 100</code> → <code>network 192.168.1.0 0.0.0.255</code></td><td>EIGRP (AD 90). <code>show ip eigrp neighbors</code></td></tr>
      <tr><td><code>router bgp 65001</code> → <code>neighbor 10.0.0.2 remote-as 65002</code>, <code>network 192.168.1.0 mask 255.255.255.0</code></td><td>BGP. <code>show ip bgp</code></td></tr>
      <tr><td><code>passive-interface gi0/0</code> (rip/ospf/eigrp 서브모드)</td><td>해당 인터페이스에서 인접 형성/업데이트 억제</td></tr>
      <tr><td><code>redistribute static</code>, <code>default-information originate</code></td><td>정적경로 재분배 / 기본경로 광고</td></tr>
      <tr><td><code>ip ospf 1 area 0</code> (인터페이스 모드)</td><td>인터페이스 단위 OSPF 활성화</td></tr>
      <tr><td><code>access-list 100 deny icmp any any</code> / <code>ip access-list extended FOO</code> 서브모드</td><td>표준(1-99)·확장(100-199)/네임드 ACL. 인터페이스에 <code>ip access-group FOO in|out</code></td></tr>
      <tr><td><code>ip nat inside</code> / <code>ip nat outside</code> (인터페이스), Global에서 <code>ip nat inside source list 1 interface Gi0/1 overload</code></td><td>PAT 오버로드 / <code>static</code> 정적 NAT. <code>show ip nat translations</code></td></tr>
      <tr><td><code>ip route 0.0.0.0 0.0.0.0 &lt;넥스트홉|인터페이스&gt;</code></td><td>기본경로 — <code>show ip route</code>의 Gateway of last resort에 표시</td></tr>
      <tr><td><code>telnet &lt;ip&gt;</code>, <code>debug ip packet</code></td><td>VTY(password 설정 시) 접속 시도 / 패킷 디버그 출력</td></tr>
    </table>
    <h3>4-1. 스위치(KS-3000) CLI — 더블클릭</h3>
    <p>스위치도 라우터와 같은 CLI입니다: <code>enable → conf t → interface fa0/1 → switchport mode access</code>,
    <code>switchport access vlan 10</code>, 트렁크는 <code>switchport mode trunk</code> + <code>switchport trunk allowed vlan add 10,20</code>.
    <code>show mac-address-table</code>, <code>show vlan brief</code>, <code>show interfaces trunk/status</code>, <code>show spanning-tree</code>로 확인하고,
    <code>spanning-tree portfast</code>, <code>switchport port-security</code>(maximum/violation/mac-address), SVI는 <code>interface Vlan1 → ip address</code>로 설정합니다.
    STP는 루트 브리지 선출부터 blocking 포트 폐기까지 실제로 계산되며, VLAN이 다르면 브로드캐스트조차 건너가지 않습니다.</p>
    <h3>5. PC 설정 · Services · Simulation</h3>
    <p>PC를 더블클릭하면 IP Configuration(Static/DHCP), Ping, Services 탭이 열립니다.
    Services에서는 <b>DHCP 임대</b>, <b>HTTP GET</b>, <b>DNS Query</b>, <b>TCP Connect</b>를 신호로 실행할 수 있고,
    Server에서는 DHCP 서버 풀과 DNS 레코드를 설정합니다.</p>
    <p>상단 <b>Simulation</b> 버튼을 켜면 신호가 이벤트 목록(Event List)으로 쌓이고
    Play/Step으로 봉투가 한 홉씩 이동합니다. 이벤트 행을 클릭하면 오른쪽 <b>SIGNAL INSPECTOR</b>에
    계층(L1~L4/App)·캡슐화 체인·MAC/IP/포트/TTL이 표시되며, 상단 필터로 신호 종류별만 볼 수 있습니다.</p>
    <p>CLI 팁: <code>?</code>는 위치별 키워드 도움말(<code>show ip ?</code> 등), <b>Tab</b> 완성,
    단축어(<code>sh ip int br</code>, <code>conf t</code>), <code>do show ip route</code>, ↑↓ 히스토리,
    인자 없는 <code>ping</code>(확장 ping 대화형), 인터페이스 상태 변경 시 <code>%LINK-5-CHANGED</code> syslog를 지원합니다.</p>`;
  $('#helpModalBg').classList.add('show');
}
function hideHelp() { $('#helpModalBg').classList.remove('show'); }
$('#helpModalClose').addEventListener('click', hideHelp);
$('#helpOkBtn').addEventListener('click', hideHelp);
$('#helpModalBg').addEventListener('pointerdown', (e) => { if (e.target === e.currentTarget) hideHelp(); });

// ---------------- 테스트 러너 ----------------
const scenarioResults = new Map();

function downloadJson(filename, obj) {
  const blob = new Blob([JSON.stringify(obj, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

function renderTestList() {
  const summary = $('#testSummary');
  const list = $('#testList');
  if (!list) return;
  const results = [...scenarioResults.values()];
  const passed = results.filter(r => r.passed).length;
  const en = currentLang === 'en';
  if (summary) {
    summary.textContent = results.length
      ? (en
        ? `Result: ${passed} PASS / ${results.length} run (of ${TEST_SCENARIOS.length} scenarios) — ${passed === results.length && results.length ? 'all scenarios passed.' : 'expand a failed scenario to inspect.'}`
        : `결과: ${passed} PASS / ${results.length} 실행됨 (전체 ${TEST_SCENARIOS.length}개 시나리오) — ${passed === results.length && results.length ? '전부 통과 시나리오입니다.' : '실패한 단계를 펼쳐 확인하세요.'}`)
      : tDyn('testIdle');
  }
  list.innerHTML = TEST_SCENARIOS.map(sc => {
    const r = scenarioResults.get(sc.id);
    const scName = typeof sc.name === 'object' ? (sc.name[currentLang] || sc.name.en) : sc.name;
    const scDesc = typeof sc.description === 'object' ? (sc.description[currentLang] || sc.description.en) : sc.description;
    const status = r
      ? (r.passed ? '<span class="test-pass">PASS</span>' : '<span class="test-fail">FAIL</span>')
      : `<span class="test-idle">${en ? 'Not run' : '미실행'}</span>`;
    const stepsHtml = r
      ? `<details class="test-steps"><summary>${r.steps.filter(s => s.pass).length}/${r.steps.length} ${en ? 'steps passed' : '단계 통과'} · ${esc(r.finishedAt || '')}</summary>` +
        r.steps.map(s => `<div class="test-step ${s.pass ? 'ok' : 'bad'}">${s.pass ? '✓' : '✗'} <b>${esc(s.step)}</b> — ${esc(s.detail)}<br><span>expected: ${esc(s.expected)} · actual: ${esc(s.actual)}</span></div>`).join('') +
        `</details>`
      : '';
    return `<div class="test-row"><div class="test-row-main"><div><b>${esc(scName)}</b><small>${esc(scDesc)}</small></div>${status}</div>${stepsHtml}` +
      `<div class="test-row-btns"><button class="secondary-btn" data-test-run="${sc.id}">${en ? 'Run' : '실행'}</button><button class="secondary-btn" data-test-save="${sc.id}" ${r ? '' : 'disabled'}>${en ? 'Save JSON' : 'JSON 저장'}</button></div></div>`;
  }).join('');
}

function openTestsModal() {
  renderTestList();
  $('#testModalBg')?.classList.add('show');
}
function closeTestsModal() {
  $('#testModalBg')?.classList.remove('show');
}
function runAllScenariosUi() {
  for (const sc of TEST_SCENARIOS) {
    const res = runScenarioById(sc.id, currentLang);
    if (res) scenarioResults.set(sc.id, res);
  }
  renderTestList();
  const passed = [...scenarioResults.values()].filter(r => r.passed).length;
  toast(currentLang === 'en' ? `Tests complete: ${passed}/${scenarioResults.size} PASS` : `테스트 완료: ${passed}/${scenarioResults.size} PASS`, passed === scenarioResults.size ? 'success' : 'error');
}

$('#testList')?.addEventListener('click', (e) => {
  const runBtn = e.target.closest?.('[data-test-run]');
  const saveBtn = e.target.closest?.('[data-test-save]');
  if (runBtn) {
    const res = runScenarioById(runBtn.dataset.testRun, currentLang);
    if (res) { scenarioResults.set(res.id, res); renderTestList(); toast(`${res.name}: ${res.passed ? 'PASS' : 'FAIL'}`, res.passed ? 'success' : 'error'); }
    return;
  }
  if (saveBtn) {
    const res = scenarioResults.get(saveBtn.dataset.testSave);
    if (res) downloadJson(`kopolio-${res.id}-result.json`, res);
  }
});
$('#testRunAll')?.addEventListener('click', runAllScenariosUi);
$('#testSaveAll')?.addEventListener('click', () => {
  if (scenarioResults.size < TEST_SCENARIOS.length) runAllScenariosUi();
  downloadJson('kopolio-test-report.json', buildReport([...scenarioResults.values()], currentLang));
  toast('테스트 결과 JSON을 저장했습니다.', 'success');
});
$('#testLoad')?.addEventListener('click', () => $('#reportInput')?.click());
$('#testClose')?.addEventListener('click', closeTestsModal);
$('#testModalClose')?.addEventListener('click', closeTestsModal);
$('#testModalBg')?.addEventListener('pointerdown', (e) => { if (e.target === e.currentTarget) closeTestsModal(); });
$('#reportInput')?.addEventListener('change', async (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  try {
    const report = JSON.parse(await file.text());
    const arr = Array.isArray(report.scenarios) ? report.scenarios : (report.id ? [report] : null);
    if (!arr) throw new Error('형식 오류');
    scenarioResults.clear();
    for (const r of arr) {
      if (r && TEST_SCENARIOS.some(sc => sc.id === r.id)) scenarioResults.set(r.id, r);
    }
    renderTestList();
    const passed = [...scenarioResults.values()].filter(r => r.passed).length;
    toast(`결과 불러오기 완료: ${passed}/${scenarioResults.size} PASS`, 'success');
  } catch {
    toast('테스트 결과 JSON을 불러오지 못했습니다. Kopolio 테스트 러너에서 저장한 파일인지 확인하세요.', 'error');
  }
});

// ---------------- 초기화 ----------------
applyLanguage(currentLang);
renderAll();
ensureEnvelope();
applyView();
requestAnimationFrame(() => fitView());
setTool('select');
updateSimButtons();
startAmbientLoop(); // OSPF/EIGRP/BGP/RIP/STP 상시 제어 트래픽
if (loadedFromStorage) {
  logSim(currentLang === 'ko' ? '저장된 토폴로지를 불러왔습니다. (브라우저 localStorage 자동 저장 중)' : 'Loaded your saved topology. (autosaving to browser localStorage)');
  toast('이전에 작업하던 토폴로지를 불러왔습니다.');
} else {
  logSim(currentLang === 'ko' ? 'Static Routing 예제 랩이 로드되었습니다. PC0 → PC1 ping을 시도해보세요.' : 'Static Routing example lab loaded. Try pinging PC0 → PC1.');
  logSim(currentLang === 'ko' ? '라우터를 더블클릭하면 CLI가 열립니다. (enable → ? 로 도움말)' : 'Double-click a router to open its CLI. (enable → ? for help)');
  toast('Static Routing 예제 랩 준비 완료 — PC0 더블클릭 → Command Prompt에서 ping 192.168.2.10', 'success');
}
