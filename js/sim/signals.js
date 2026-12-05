// 신호(Signal) 분류 체계 — 엔진이 흘리는 모든 신호는 여기에 등록된 타입으로 분류된다.
// 새 장비/서비스를 추가할 때는 이 레지스트리에 신호 타입을 등록하면
// 이벤트 목록·인스펙터·필터 UI가 자동으로 분류를 표시한다.

let counter = 1;

export const SIGNAL_LAYERS = {
  PHYSICAL: { id: 'PHYSICAL', level: 1, label: 'L1 Physical', short: 'L1' },
  DATA_LINK: { id: 'DATA_LINK', level: 2, label: 'L2 Data Link', short: 'L2' },
  NETWORK: { id: 'NETWORK', level: 3, label: 'L3 Network', short: 'L3' },
  TRANSPORT: { id: 'TRANSPORT', level: 4, label: 'L4 Transport', short: 'L4' },
  APPLICATION: { id: 'APPLICATION', level: 7, label: 'Application', short: 'APP' },
};

// type → 분류 메타데이터. encapsulated 는 외곽→내곽 헤더 체인.
export const SIGNAL_TYPES = {
  LINK_UP:            { label: 'Link Up',            layer: 'PHYSICAL',   protocol: 'Carrier',  color: '#94a3b8', encapsulated: ['LINK_UP'] },
  LINK_DOWN:          { label: 'Link Down',          layer: 'PHYSICAL',   protocol: 'Carrier',  color: '#64748b', encapsulated: ['LINK_DOWN'] },
  ELECTRICAL_SIGNAL:  { label: 'Electrical Signal',  layer: 'PHYSICAL',   protocol: 'Copper',   color: '#94a3b8', encapsulated: ['ELECTRICAL_SIGNAL'] },
  OPTICAL_SIGNAL:     { label: 'Optical Signal',     layer: 'PHYSICAL',   protocol: 'Fiber',    color: '#f59e0b', encapsulated: ['OPTICAL_SIGNAL'] },

  ETHERNET_FRAME:     { label: 'Ethernet Frame',     layer: 'DATA_LINK',  protocol: 'Ethernet', color: '#64748b', encapsulated: ['ETHERNET_FRAME'] },
  ARP_REQUEST:        { label: 'ARP Request',        layer: 'DATA_LINK',  protocol: 'ARP',      color: '#2563eb', encapsulated: ['ETHERNET_FRAME', 'ARP_REQUEST'] },
  ARP_REPLY:          { label: 'ARP Reply',          layer: 'DATA_LINK',  protocol: 'ARP',      color: '#2563eb', encapsulated: ['ETHERNET_FRAME', 'ARP_REPLY'] },

  IP_PACKET:          { label: 'IPv4 Packet',        layer: 'NETWORK',    protocol: 'IP',       color: '#0f766e', encapsulated: ['ETHERNET_FRAME', 'IP_PACKET'] },
  ICMP_ECHO_REQUEST:  { label: 'ICMP Echo Request',  layer: 'NETWORK',    protocol: 'ICMP',     color: '#dc2626', encapsulated: ['ETHERNET_FRAME', 'IP_PACKET', 'ICMP_ECHO_REQUEST'] },
  ICMP_ECHO_REPLY:    { label: 'ICMP Echo Reply',    layer: 'NETWORK',    protocol: 'ICMP',     color: '#dc2626', encapsulated: ['ETHERNET_FRAME', 'IP_PACKET', 'ICMP_ECHO_REPLY'] },
  ICMP_DEST_UNREACHABLE: { label: 'ICMP Dest Unreachable', layer: 'NETWORK', protocol: 'ICMP', color: '#b91c1c', encapsulated: ['ETHERNET_FRAME', 'IP_PACKET', 'ICMP_DEST_UNREACHABLE'] },
  ICMP_TTL_EXPIRED:   { label: 'ICMP Time Exceeded', layer: 'NETWORK',    protocol: 'ICMP',     color: '#b91c1c', encapsulated: ['ETHERNET_FRAME', 'IP_PACKET', 'ICMP_TTL_EXPIRED'] },
  NAT_TRANSLATION:    { label: 'NAT Translation',    layer: 'NETWORK',    protocol: 'NAT',      color: '#9333ea', encapsulated: ['IP_PACKET', 'NAT_TRANSLATION'] },

  TCP_SYN:            { label: 'TCP SYN',            layer: 'TRANSPORT',  protocol: 'TCP',      color: '#7c3aed', encapsulated: ['ETHERNET_FRAME', 'IP_PACKET', 'TCP_SYN'] },
  TCP_SYN_ACK:        { label: 'TCP SYN-ACK',        layer: 'TRANSPORT',  protocol: 'TCP',      color: '#7c3aed', encapsulated: ['ETHERNET_FRAME', 'IP_PACKET', 'TCP_SYN_ACK'] },
  TCP_ACK:            { label: 'TCP ACK',            layer: 'TRANSPORT',  protocol: 'TCP',      color: '#7c3aed', encapsulated: ['ETHERNET_FRAME', 'IP_PACKET', 'TCP_ACK'] },
  TCP_DATA:           { label: 'TCP Data',           layer: 'TRANSPORT',  protocol: 'TCP',      color: '#8b5cf6', encapsulated: ['ETHERNET_FRAME', 'IP_PACKET', 'TCP_DATA'] },
  TCP_RST:            { label: 'TCP RST',            layer: 'TRANSPORT',  protocol: 'TCP',      color: '#991b1b', encapsulated: ['ETHERNET_FRAME', 'IP_PACKET', 'TCP_RST'] },
  TCP_FIN:            { label: 'TCP FIN',            layer: 'TRANSPORT',  protocol: 'TCP',      color: '#7c3aed', encapsulated: ['ETHERNET_FRAME', 'IP_PACKET', 'TCP_FIN'] },
  UDP_PACKET:         { label: 'UDP Datagram',       layer: 'TRANSPORT',  protocol: 'UDP',      color: '#059669', encapsulated: ['ETHERNET_FRAME', 'IP_PACKET', 'UDP_PACKET'] },
  NTP_REQUEST:        { label: 'NTP Client Request', layer: 'APPLICATION', protocol: 'NTP',     color: '#0d9488', srcPort: 123, dstPort: 123, encapsulated: ['ETHERNET_FRAME', 'IP_PACKET', 'UDP_PACKET', 'NTP_REQUEST'] },
  NTP_RESPONSE:       { label: 'NTP Server Response', layer: 'APPLICATION', protocol: 'NTP',    color: '#0d9488', srcPort: 123, dstPort: 123, encapsulated: ['ETHERNET_FRAME', 'IP_PACKET', 'UDP_PACKET', 'NTP_RESPONSE'] },

  DHCP_DISCOVER:      { label: 'DHCP Discover',      layer: 'APPLICATION', protocol: 'DHCP',    color: '#d97706', srcPort: 68, dstPort: 67, encapsulated: ['ETHERNET_FRAME', 'IP_PACKET', 'UDP_PACKET', 'DHCP_DISCOVER'] },
  DHCP_OFFER:         { label: 'DHCP Offer',         layer: 'APPLICATION', protocol: 'DHCP',    color: '#d97706', srcPort: 67, dstPort: 68, encapsulated: ['ETHERNET_FRAME', 'IP_PACKET', 'UDP_PACKET', 'DHCP_OFFER'] },
  DHCP_REQUEST:       { label: 'DHCP Request',       layer: 'APPLICATION', protocol: 'DHCP',    color: '#d97706', srcPort: 68, dstPort: 67, encapsulated: ['ETHERNET_FRAME', 'IP_PACKET', 'UDP_PACKET', 'DHCP_REQUEST'] },
  DHCP_ACK:           { label: 'DHCP ACK',           layer: 'APPLICATION', protocol: 'DHCP',    color: '#d97706', srcPort: 67, dstPort: 68, encapsulated: ['ETHERNET_FRAME', 'IP_PACKET', 'UDP_PACKET', 'DHCP_ACK'] },
  DNS_QUERY:          { label: 'DNS Query',          layer: 'APPLICATION', protocol: 'DNS',     color: '#0891b2', srcPort: 53, dstPort: 53, encapsulated: ['ETHERNET_FRAME', 'IP_PACKET', 'UDP_PACKET', 'DNS_QUERY'] },
  DNS_RESPONSE:       { label: 'DNS Response',       layer: 'APPLICATION', protocol: 'DNS',     color: '#0891b2', srcPort: 53, dstPort: 53, encapsulated: ['ETHERNET_FRAME', 'IP_PACKET', 'UDP_PACKET', 'DNS_RESPONSE'] },
  HTTP_REQUEST:       { label: 'HTTP Request',       layer: 'APPLICATION', protocol: 'HTTP',    color: '#ea580c', dstPort: 80, encapsulated: ['ETHERNET_FRAME', 'IP_PACKET', 'TCP_DATA', 'HTTP_REQUEST'] },
  HTTP_RESPONSE:      { label: 'HTTP Response',      layer: 'APPLICATION', protocol: 'HTTP',    color: '#ea580c', srcPort: 80, encapsulated: ['ETHERNET_FRAME', 'IP_PACKET', 'TCP_DATA', 'HTTP_RESPONSE'] },
  TELNET:             { label: 'Telnet',             layer: 'APPLICATION', protocol: 'Telnet',  color: '#475569', dstPort: 23, encapsulated: ['ETHERNET_FRAME', 'IP_PACKET', 'TCP_DATA', 'TELNET'] },
};

export function classifySignalType(type) {
  const meta = SIGNAL_TYPES[type] || SIGNAL_TYPES.IP_PACKET;
  const layer = SIGNAL_LAYERS[meta.layer] || SIGNAL_LAYERS.NETWORK;
  return { type: SIGNAL_TYPES[type] ? type : 'IP_PACKET', label: meta.label, layer: layer.id, layerLabel: layer.label, layerShort: layer.short, level: layer.level, protocol: meta.protocol, color: meta.color, encapsulated: [...meta.encapsulated] };
}

// 신호(5520 PDU) 생성. 모든 이벤트는 이 객체의 스냅샷을 달고 다닌다.
export function makeSignal(template = {}) {
  const type = template.type || 'IP_PACKET';
  const meta = classifySignalType(type);
  const typeDef = SIGNAL_TYPES[type] || {};
  return {
    id: `sig-${Date.now().toString(36)}-${(counter++).toString(36)}`,
    ...meta,
    srcIP: template.srcIP || '',
    dstIP: template.dstIP || '',
    srcMac: template.srcMac || '',
    dstMac: template.dstMac || '',
    srcPort: template.srcPort ?? typeDef.srcPort ?? null,
    dstPort: template.dstPort ?? typeDef.dstPort ?? null,
    ttl: template.ttl ?? null,
    seq: template.seq ?? null,
    ack: template.ack ?? null,
    flags: template.flags || '',
    size: template.size ?? 64,
    payload: template.payload || '',
  };
}

export function signalSnapshot(signal, overrides = {}) {
  return { ...signal, encapsulated: [...signal.encapsulated], ...overrides };
}

// 새 신호 타입 등록 (확장 지점)
export function registerSignalType(type, meta) {
  SIGNAL_TYPES[type] = { layer: 'APPLICATION', protocol: type, color: '#64748b', encapsulated: [type], ...meta };
}
