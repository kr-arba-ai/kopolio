// IP 주소 유틸리티 — 라우팅 계산의 기반

export function parseIP(str) {
  if (typeof str !== 'string') return null;
  const parts = str.trim().split('.');
  if (parts.length !== 4) return null;
  const out = [];
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    const n = Number(p);
    if (n < 0 || n > 255) return null;
    out.push(n);
  }
  return out;
}

export function isValidIP(str) { return parseIP(str) !== null; }

export function ipToInt(str) {
  const p = parseIP(str);
  if (!p) return null;
  return ((p[0] << 24) >>> 0) + (p[1] << 16) + (p[2] << 8) + p[3];
}

export function intToIP(n) {
  n = n >>> 0;
  return `${(n >>> 24) & 255}.${(n >>> 16) & 255}.${(n >>> 8) & 255}.${n & 255}`;
}

// 마스크가 연속적인지(1이 연속 후 0) 검증하고 prefix 길이 반환
export function maskToPrefix(mask) {
  const v = ipToInt(mask);
  if (v === null) return null;
  let count = 0;
  let seenZero = false;
  for (let i = 31; i >= 0; i--) {
    const bit = (v >>> i) & 1;
    if (bit === 1) {
      if (seenZero) return null; // 비연속 마스크
      count++;
    } else seenZero = true;
  }
  return count;
}

export function isValidMask(str) { return maskToPrefix(str) !== null; }

export function prefixToMask(len) {
  if (len <= 0) return '0.0.0.0';
  const v = (0xffffffff << (32 - len)) >>> 0;
  return intToIP(v);
}

export function networkAddress(ip, mask) {
  const a = ipToInt(ip), b = ipToInt(mask);
  if (a === null || b === null) return null;
  return intToIP((a & b) >>> 0);
}

export function broadcastAddress(ip, mask) {
  const a = ipToInt(ip), b = ipToInt(mask);
  if (a === null || b === null) return null;
  return intToIP(((a & b) | (~b >>> 0)) >>> 0);
}

export function wildcardFromMask(mask) {
  const b = ipToInt(mask);
  if (b === null) return null;
  return intToIP(~b >>> 0);
}

export function sameSubnet(ip1, mask, ip2) {
  const n1 = networkAddress(ip1, mask);
  const n2 = networkAddress(ip2, mask);
  return n1 !== null && n1 === n2;
}

export function ipInNetwork(ip, network, mask) {
  return sameSubnet(ip, mask, network);
}

// OSPF wildcard 범위 판정: (ip & ~wildcard) == (network & ~wildcard)
export function ipInWildcard(ip, network, wildcard) {
  const a = ipToInt(ip), n = ipToInt(network), w = ipToInt(wildcard);
  if (a === null || n === null || w === null) return null;
  const care = ~w >>> 0;
  return ((a & care) >>> 0) === ((n & care) >>> 0);
}

export function formatPrefix(network, mask) {
  const p = maskToPrefix(mask);
  return p === null ? `${network} ${mask}` : `${network}/${p}`;
}
