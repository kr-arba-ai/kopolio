// 디바이스 핸들러 레지스트리 — 새 장비를 계속 개발하기 위한 확장 지점.
// 사용법: registerDeviceHandler('firewall', { decideEgress(ctx){...}, openPorts() {...} })
// 코어 엔진은 디바이스 타입을 직접 알지 않고 이 레지스트리로만 핸들러를 찾는다.
import { routerHandler } from './devices/router.js';
import { switchHandler } from './devices/switch.js';
import { endpointHandler } from './devices/endpoint.js';
import { serverHandler } from './devices/server.js';
import { l3switchHandler } from './devices/l3switch.js';

const registry = new Map();

export function registerDeviceHandler(type, handler) {
  registry.set(type, handler);
}

export function getDeviceHandler(type) {
  return registry.get(type) || null;
}

export function registeredDeviceTypes() {
  return [...registry.keys()];
}

registerDeviceHandler('router', routerHandler);
registerDeviceHandler('switch', switchHandler);
registerDeviceHandler('pc', endpointHandler);
registerDeviceHandler('server', serverHandler);
registerDeviceHandler('l3switch', l3switchHandler);
