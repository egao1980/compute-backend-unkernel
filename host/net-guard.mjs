// compute-backend-unkernel net guard (#3): wraps unkernel's directBackend() for
// "network": "direct". The guest may reach the internet, never the host it runs
// on: refused are loopback (127/8, ::1), "this network" (0/8, ::), link-local
// (169.254/16 with the cloud metadata endpoints, fe80::/10), multicast and
// broadcast, and every address of the host's own interfaces (a service bound to
// 0.0.0.0 is reachable through the host's LAN address). IPv4-mapped IPv6 is
// judged as IPv4. A host that is not an IP literal is refused too: the guest's
// packets always carry addresses (its DNS answers come from lookup()).
//
// No unkernel import: the module is pure, so tests load it without a kernel.

import net from "node:net";
import os from "node:os";

function ipv4Octets(addr) {
  const parts = addr.split(".");
  if (parts.length !== 4) return null;
  const octets = parts.map((p) => (/^\d{1,3}$/.test(p) ? Number(p) : NaN));
  return octets.every((o) => o >= 0 && o <= 255) ? octets : null;
}

// "::ffff:1.2.3.4" (any case, also the hex form ::ffff:102:304) → "1.2.3.4", else null.
function mappedIpv4(addr) {
  const a = addr.toLowerCase();
  const dotted = /^(?:0{0,4}:){0,5}:?ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(a) ?? /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(a);
  if (dotted) return dotted[1];
  const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(a);
  if (hex) {
    const hi = parseInt(hex[1], 16), lo = parseInt(hex[2], 16);
    return `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
  }
  return null;
}

// The 8 groups of an IPv6 address as numbers, or null.
function ipv6Groups(addr) {
  let a = addr.toLowerCase().split("%")[0];
  if (a.includes(".")) return null; // mapped forms are handled as IPv4
  const halves = a.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const fill = halves.length === 2 ? 8 - head.length - tail.length : 0;
  if (fill < 0) return null;
  const groups = [...head, ...Array(fill).fill("0"), ...tail];
  if (groups.length !== 8 || !groups.every((g) => /^[0-9a-f]{1,4}$/.test(g))) return null;
  return groups.map((g) => parseInt(g, 16));
}

function sameAddress(a, b) {
  const v4a = net.isIPv4(a) ? a : mappedIpv4(a);
  const v4b = net.isIPv4(b) ? b : mappedIpv4(b);
  if (v4a || v4b) return v4a === v4b;
  const ga = ipv6Groups(a), gb = ipv6Groups(b);
  return !!ga && !!gb && ga.every((g, i) => g === gb[i]);
}

/** The host's own interface addresses (every family, every interface). */
export function hostAddresses() {
  return Object.values(os.networkInterfaces()).flat().filter(Boolean).map((i) => i.address);
}

/**
 * Why HOST may not be reached from the guest (a short string), or null when it may.
 * OWN: the host's own addresses (default hostAddresses()).
 */
export function refusal(host, own = hostAddresses()) {
  if (typeof host !== "string" || net.isIP(host) === 0) return "not an IP address";
  const v4 = net.isIPv4(host) ? host : mappedIpv4(host);
  if (v4) {
    const o = ipv4Octets(v4);
    if (!o) return "not an IP address";
    if (o[0] === 127) return "loopback";
    if (o[0] === 0) return "this network (0/8)";
    if (o[0] === 169 && o[1] === 254) return "link-local (169.254/16)";
    if (o[0] >= 224) return "multicast or reserved (224/3)";
  } else {
    const g = ipv6Groups(host);
    if (!g) return "not an IP address";
    if (g.every((x) => x === 0)) return "unspecified (::)";
    if (g.slice(0, 7).every((x) => x === 0) && g[7] === 1) return "loopback (::1)";
    if ((g[0] & 0xffc0) === 0xfe80) return "link-local (fe80::/10)";
    if ((g[0] & 0xff00) === 0xff00) return "multicast (ff00::/8)";
  }
  if (own.some((a) => sameAddress(host, a))) return "an address of this host";
  return null;
}

/** A connection that never opens: onClose(error) on the next turn, no other event. */
function refusedConnection(ev, reason) {
  let done = false;
  setImmediate(() => {
    if (!done) {
      done = true;
      ev.onClose(Object.assign(new Error(`refused by the unkernel host: ${reason}`), { code: "ECONNREFUSED" }));
    }
  });
  return {
    write() {},
    end() {},
    destroy() { done = true; },
    pause() {},
    resume() {},
    get buffered() { return 0; },
  };
}

/**
 * INNER (a NetBackend, e.g. directBackend()) whose connect() refuses what
 * refusal() names. OWN: a function returning the host's addresses, read at
 * each connect (interfaces come and go). lookup() and close() pass through.
 */
export function guardedBackend(inner, { own = hostAddresses, onRefuse = () => {} } = {}) {
  return {
    connect(addr, ev) {
      const reason = refusal(addr?.host, own());
      if (reason) {
        onRefuse(addr, reason);
        return refusedConnection(ev, reason);
      }
      return inner.connect(addr, ev);
    },
    lookup: (name) => inner.lookup(name),
    close: () => inner.close?.(),
  };
}
