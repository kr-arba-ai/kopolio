// PC 디바이스 핸들러 — 엔드호스트 스택 (IP 설정/게이트웨이 판정)
import { isValidIP, isValidMask, sameSubnet } from '../../ip.js';
import { linksOfDevice } from '../../topology.js';

export function endpointDecide(ctx) {
  const { device, pdu, isSource } = ctx;
  if (!isSource) {
    return { action: 'drop', reason: 'wrong-host', info: `${device.label}: 이 호스트는 최종 목적지가 아닙니다. 게이트웨이를 확인하세요.` };
  }
  const net = device.net || {};
  if (!net.ip || !isValidMask(net.mask || '')) {
    return { action: 'drop', reason: 'no-ip', info: `${device.label}: IP 주소가 설정되지 않았습니다. (IP Configuration 확인)` };
  }
  let targetIp;
  if (sameSubnet(net.ip, net.mask, pdu.dstIP)) targetIp = pdu.dstIP;
  else if (net.gateway && isValidIP(net.gateway)) targetIp = net.gateway;
  else return { action: 'drop', reason: 'no-gateway', info: `${device.label}: 원격 네트워크에 대한 기본 게이트웨이가 설정되지 않았습니다.` };

  const myLinks = linksOfDevice(ctx.state, device.id);
  const link = myLinks[0] || null;
  return {
    action: 'forward',
    link,
    targetIp,
    info: `${device.label} → ${targetIp === pdu.dstIP ? `직접 전송 (${pdu.dstIP})` : `게이트웨이 ${targetIp} 로 전송`}`,
  };
}

export const endpointHandler = {
  decideEgress: endpointDecide,
  openPorts() { return []; },
};
