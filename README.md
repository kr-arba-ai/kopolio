# Kopolio

![Kopolio logo](assets/logo.svg)

> **🤖 Built with Tinsel Alpha AI** — Kopolio was designed and built through
> close collaboration with **Tinsel Alpha AI** as an AI pair-programming partner.
> From the simulation engine and NetOS CLI to the labs, bilingual UI, and the
> 177-test suite, every part of this project was planned, implemented,
> reviewed, and refined together with Tinsel Alpha AI. See
> [Built with Tinsel Alpha AI](#built-with-tinsel-alpha-ai) below.

> **🚧 Work in progress — this project is NOT finished.**
> The core simulator runs and is covered by 177 automated tests, but Kopolio is
> still under active development: many features are missing, several are
> simplified models rather than full protocol implementations, and bugs remain.
> Expect gaps — see [Status & known limitations](#status--known-limitations)
> before relying on feature completeness.

**Build it. Configure it. Watch every packet.**

Kopolio is a browser-based **network topology lab and Packet Tracer–style simulator**.
Drag devices onto a canvas, wire them up, configure them through a realistic
command-line interface, then watch every frame and packet travel the network —
ARP resolution, switching, routing, ACL/NAT processing, and application services
included. It is built for learning networking by doing: type the commands you
would type on real equipment, and see exactly what the network does with them.

## Screenshots

The Static Routing example lab on the canvas — devices, wired links with port
labels, and English test-item notes:

<img src="docs/screenshots/topology-static-lab.png" alt="Kopolio canvas with the Static Routing example lab: PCs, switches and routers wired together with test-item notes" width="920">

The NetOS CLI in a router window (`enable`, `show ip route`,
`show ip interface brief`):

<img src="docs/screenshots/cli-router.png" alt="Router CLI window showing show ip route and show ip interface brief output" width="920">

A PC command-prompt ping in flight — sequential replies, the ICMP packet
traveling the topology, and the Simulation Panel with event log and signal
inspector:

<img src="docs/screenshots/pc-ping-simulation.png" alt="PC command prompt running ping while the ICMP packet travels the topology and the Simulation Panel shows the event log and signal inspector" width="920">

## Features (current build — incomplete)

- **Real CLI, not buttons** — Kopolio NetOS CLI for routers and switches with
  EXEC / global / interface / routing-process / line modes, `?` help that appears
  instantly as you type, Tab completion, keyword abbreviations
  (`no sh`, `ip add`, …), and command history (↑/↓).
- **Routing & switching protocols** — static routes, RIP, OSPF, EIGRP, BGP,
  VLANs and trunks, STP/RSTP (blocking ports glow orange), LACP EtherChannels,
  ACLs, NAT/PAT, DHCP relay.
- **Hosts that behave like hosts** — PCs have a real command prompt
  (`ping`, `tracert`, `ipconfig`, `arp -a`, `route print`, `nslookup`,
  `telnet`, `ntpdate`, …) and a fake web browser. Servers provide HTTP, DHCP,
  DNS, and NTP services.
- **Signal-level simulation** — every packet is a classified signal
  (L1 carrier → Ethernet/ARP → IPv4/ICMP/NAT → TCP/UDP → DHCP/DNS/HTTP/NTP)
  shown in the Simulation panel with a filterable event log and a signal
  inspector (encapsulation chain, MAC/IP, ports, TTL, SEQ/ACK, payload).
  The first ping loses a packet to ARP (`.!!!!`, 80%) just like real gear.
- **Ambient control plane** — OSPF/EIGRP/BGP/RIP hellos and STP BPDUs flow
  continuously between adjacent devices, including on blocking links.
- **12 example labs** — from two-router static routing to RSTP rapid-PVST,
  each with English test-item notes describing what to configure and verify.
- **Built-in test runner** — 8 standard scenarios (EN/KO) that configure
  devices through the CLI and verify operation end to end, with JSON
  save/load of results per file.
- **Bilingual UI (EN/KO)** — English by default, switchable instantly from the
  top-right language button; switching re-renders open panels and windows live.
- **Topology save/load** — autosaved to browser storage, export/import as
  `.kopolio.json` files, with undo (Ctrl+Z) for destructive actions.

## Built with Tinsel Alpha AI

Kopolio is a **Tinsel Alpha AI–built project**. Tinsel Alpha AI acted as the
development partner throughout: it designed the signal-simulation architecture,
implemented the NetOS CLI and routing/L2 engines, built the PC command prompt
and web browser, created the example labs and bilingual test scenarios, and
iteratively refined the UI and behavior against hands-on feedback — including
real-equipment details such as ARP first-packet timeouts, `%OSPF-5-ADJCHG`
adjacency logs, STP orange blocking links, LACP bundles, and one-by-one ping
printing. The full instruction and implementation history is documented in
[`summary.html`](summary.html).

## Status & Known Limitations

**Kopolio is unfinished and under active development.** The items below are
intentionally prominent so nobody mistakes the current build for a complete
product.

- **Still to be added:** many everyday simulator features do not exist yet —
  wireless devices (palette item is disabled), IPv6, cloud/multiuser features,
  richer physical-layer behavior, more device types, and broader CLI command
  coverage (unimplemented commands answer with an invalid-input error).
- **Simplified protocol models:** OSPF, EIGRP, BGP, STP/RSTP, and LACP are
  functional teaching models, not bit-exact protocol stacks. Expect
  simplifications in areas such as multi-area OSPF/DR election detail,
  EIGRP DUAL edge cases, BGP attributes/policy depth, RSTP proposal/agreement
  synchronization, and LACP negotiation/load-balancing internals.
- **Simplified services:** the web server serves static pages over plain HTTP
  only (no HTTPS); DHCP/DNS/NTP cover the common paths but not every option or
  edge case (no DNSSEC, no NTP authentication, limited lease failure modes).
- **Known rough edges:** some actions and edge cases are still buggy or
  inconsistent — e.g. less-common CLI subcommands, unusual topologies
  (loops, asymmetric links), and timing/animation details may misbehave.
  Touch/mobile usability is limited.
- **Testing scope:** 177 automated assertions and 8 standard scenarios pass,
  but coverage is far from exhaustive; unsupported configurations may fail
  silently or produce “invalid” errors.

Planned direction: more complete protocol implementations, broader CLI
coverage, more device types and labs, more service depth (including IPv6 and
wireless), and a larger automated scenario suite. Contributions and bug
reports are welcome — expect the feature set below to keep changing.

## Devices

| Device | Model | Role |
|---|---|---|
| Router | **KR-1000** | NetOS CLI · L3 routing (static/RIP/OSPF/EIGRP/BGP, ACL, NAT/PAT) |
| L2 Switch | **KS-3000** | NetOS CLI · switching, VLAN/trunk, STP/RSTP, LACP |
| L3 Switch | **KS-9000** | NetOS CLI · SVI inter-VLAN routing, routed ports, DHCP relay |
| PC | **KP-100** | End host · command prompt + web browser |
| Server | **KS-100** | HTTP / DHCP / DNS / NTP services |

## Quick Start

**Prerequisites:** Node.js 18 or newer. Kopolio has **zero npm dependencies** —
there is nothing to install.

```bash
git clone <your-repository-url> kopolio   # or just unzip the folder
cd kopolio
npm start                                  # runs node server.js
```

Then open <http://localhost:5173> in your browser.

> On Windows PowerShell the same commands work. To use a different port:
> `set PORT=5174` (PowerShell: `$env:PORT=5174`) then `npm start`.

> **Note:** always serve it over http://localhost — opening `index.html`
> directly via `file://` will not work, because the app is built from ES modules.

## How to Use

1. **Place devices** — click a device in the palette, then click the canvas.
   (Or load an example lab from *Example Labs* to start instantly.)
2. **Connect them** — pick a cable (straight / cross-over / fiber), click the
   first device, **choose its port**, then click the second device and
   **choose its port**. Parallel links between the same pair fan out
   automatically — handy for redundant trunks and LACP bundles.
3. **Configure** — double-click a router/switch to open its CLI, or a PC/server
   for IP configuration, command prompt, browser, and services.
   Clicking a device's name label (or pressing **F2**) renames it inline.
4. **Verify** — run `ping`/`tracert` from a PC prompt or any CLI and watch the
   packets travel. Use **Realtime** mode for instant animation, or
   **Simulation** mode to step/play the signal flow in the bottom panel.
5. **Move things efficiently** — Shift+click or drag a box to select several
   devices, then drag once to move them all. Text notes can be dropped on the
   canvas for test items and instructions.

### Example CLI session

```
R1> enable
R1# configure terminal
R1(config)# interface gigabitEthernet0/0
R1(config-if)# ip address 192.168.1.1 255.255.255.0
R1(config-if)# no shutdown
R1(config-if)# exit
R1(config)# ip route 192.168.2.0 255.255.255.0 gigabitEthernet0/1
R1(config)# router ospf 1
R1(config-router)# network 10.0.0.0 0.0.0.3 area 0
```

Adjacencies and link state changes print system logs exactly like real
equipment (`%OSPF-5-ADJCHG … from LOADING to FULL, Loading Done`,
`%DUAL-5-NBRCHANGE … is up: new adjacency`, `%SPANTREE-5-PORTSTATE …`).

## Example Labs

Static Routing · RIP · OSPF · EIGRP · BGP · PAT NAT · ACL ·
VLAN/Trunk · L3 Inter-VLAN · DHCP Relay · STP Redundant · RSTP Rapid-PVST

Each lab arrives pre-configured with English test-item notes, e.g. *"PC0 ↔ PC1
ping must succeed; check the discarding port (orange link) with
`show spanning-tree mode rstp`."*

## Running the Tests

```bash
npm test        # node tests/run-tests.mjs
```

The suite runs **177 assertions** against the engine and CLI — routing
protocols, ACL/NAT, VLAN/STP/RSTP, LACP, PC commands, HTTP/NTP, log wording,
`no …` abbreviations, parallel-link offsets — plus the 8 standard scenarios in
both English and Korean. All must pass.

## Project Structure

```
kopolio/
├── index.html              UI shell (palette, labs, simulation panel, modals)
├── server.js               Zero-dependency static dev server (port 5173)
├── summary.html            Full instruction & implementation history (English)
├── css/style.css           Bright modern theme
├── assets/logo.svg         Topology-shaped Kopolio logo / favicon
├── js/
│   ├── app.js              Canvas UI, device windows, playback, i18n, test runner
│   ├── cli.js              NetOS CLI (router / L2 / L3): modes, completion, logs
│   ├── pccli.js            PC command-prompt engine
│   ├── topology.js         Device models, labs, links, serialization
│   ├── routing.js          RIB/adjacency computation, ACL & NAT helpers
│   ├── ip.js               IP address utilities
│   ├── engine.js           Facade re-exporting the simulation engine
│   ├── sim/
│   │   ├── core.js         Signal propagation core (ARP, TTL, ACL, NAT, transport)
│   │   ├── signals.js      Signal classification & encapsulation registry
│   │   ├── registry.js     Device-handler registry (extension point)
│   │   └── devices/        Per-type handlers (router, switch, l3switch, endpoint, server)
│   └── tests/scenarios.js  8 bilingual standard scenarios + JSON reports
└── tests/run-tests.mjs     Node test suite (177 assertions)
```

### Extending Kopolio

- **New device type:** write a handler in `js/sim/devices/<device>.js` and
  register it with `registerDeviceHandler()`. The core engine never hard-codes
  device types.
- **New signal:** add its type and classification in `js/sim/signals.js`.

## Troubleshooting

- **Port 5173 already in use** — start on another port: `$env:PORT=5174; npm start`.
- **Blank page** — make sure you opened `http://localhost:5173`, not the
  `file://` path.
- **Lost a topology?** — *New* and lab loads keep an undo snapshot: press
  Ctrl+Z or the Undo button to restore.

## License

Private project. All rights reserved.
