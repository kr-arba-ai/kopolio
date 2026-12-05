// Server 디바이스 핸들러 — 엔드포인트 송신 + 서비스 포트(DHCP/DNS/HTTP)
import { endpointDecide } from './endpoint.js';
import { primaryIP } from '../../topology.js';

export const serverHandler = {
  decideEgress: endpointDecide,

  openPorts(device) {
    const ports = [];
    if (device.web?.enabled !== false) ports.push({ port: device.web?.port || 80, proto: 'tcp', service: 'http' });
    if (device.dnsEnabled !== false) ports.push({ port: 53, proto: 'udp', service: 'dns' });
    if (device.dhcpConfig?.enabled) ports.push({ port: 67, proto: 'udp', service: 'dhcp' });
    return ports;
  },

  // 이름 → IP 해석: 명시 레코드 우선, 없으면 디바이스명(라벨/호스트명) 매칭
  dnsResolve(state, device, name) {
    const key = String(name || '').trim();
    if (device.dnsRecords && device.dnsRecords[key]) return device.dnsRecords[key];
    const lower = key.toLowerCase();
    const found = state.devices.find(d => d.label.toLowerCase() === lower || (d.hostname || '').toLowerCase() === lower);
    if (found) return primaryIP(found) || null;
    return null;
  },
};
