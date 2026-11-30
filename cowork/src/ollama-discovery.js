'use strict';

/**
 * Local & LAN Ollama Autodiscovery (zero external dependencies).
 *
 * Strategy:
 *   1. Probe localhost (127.0.0.1:11434) + OLLAMA_HOST env var + any saved URLs immediately.
 *   2. Collect active LAN peers from the OS ARP table (`arp -a`) and all non-internal IPv4 /24 subnets.
 *   3. Fast parallel TCP connect sweep on port 11434 (450ms timeout, concurrency 48).
 *   4. Only query HTTP GET /api/tags & /api/version on hosts with an open port 11434.
 *   5. Deduplicate own-machine LAN IP against 127.0.0.1 and sort (local first, then lowest latency).
 */

const os = require('os');
const net = require('net');
const dns = require('dns').promises;
const { execFile } = require('child_process');

const DEFAULT_PORT = 11434;
const USER_AGENT = 'mx-Cowork-OllamaDiscovery/1.0';

function tcpProbe(host, port = DEFAULT_PORT, timeoutMs = 450) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const sock = new net.Socket();
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      try { sock.destroy(); } catch {}
      resolve({ ok, latencyMs: Date.now() - t0 });
    };
    sock.setTimeout(timeoutMs);
    sock.once('connect', () => finish(true));
    sock.once('timeout', () => finish(false));
    sock.once('error', () => finish(false));
    try {
      sock.connect(port, host);
    } catch {
      finish(false);
    }
  });
}

async function reverseDns(ip, timeoutMs = 250) {
  if (!ip || ip === '127.0.0.1' || ip === 'localhost') return os.hostname();
  try {
    const res = await Promise.race([
      dns.reverse(ip),
      new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), timeoutMs)),
    ]);
    if (Array.isArray(res) && res[0]) return String(res[0]).replace(/\.$/, '');
  } catch {}
  return '';
}

async function inspectOllamaUrl(baseUrl, { isLocal = false, host = '', port = DEFAULT_PORT, timeoutMs = 2200 } = {}) {
  const cleanUrl = String(baseUrl || '').trim().replace(/\/+$/, '');
  if (!cleanUrl) return null;
  const t0 = Date.now();
  try {
    const tagsRes = await fetch(`${cleanUrl}/api/tags`, {
      headers: { 'user-agent': USER_AGENT },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!tagsRes.ok) return null;
    const data = await tagsRes.json().catch(() => null);
    if (!data || !Array.isArray(data.models)) return null;

    const latencyMs = Date.now() - t0;
    let version = '';
    try {
      const vRes = await fetch(`${cleanUrl}/api/version`, {
        headers: { 'user-agent': USER_AGENT },
        signal: AbortSignal.timeout(800),
      });
      if (vRes.ok) {
        const vData = await vRes.json().catch(() => null);
        if (vData?.version) version = String(vData.version);
      }
    } catch {}

    const hostname = await reverseDns(host).catch(() => '');
    const models = data.models
      .filter((m) => m && m.name)
      .map((m) => ({
        name: m.name,
        params: m.details?.parameter_size || '',
        family: m.details?.family || '',
        size: m.size || 0,
      }))
      .sort((a, b) => a.name.localeCompare(b.name));

    return {
      url: cleanUrl,
      host: host || new URL(cleanUrl).hostname,
      hostname: hostname || '',
      port,
      isLocal: Boolean(isLocal),
      version,
      latencyMs,
      modelCount: models.length,
      models,
    };
  } catch {
    return null;
  }
}

function getLocalIpv4Subnets() {
  const ifaces = os.networkInterfaces() || {};
  const ownIps = new Set();
  const subnets = new Map(); // prefix "a.b.c" -> { iface, ownIp, priority }

  for (const [name, entries] of Object.entries(ifaces)) {
    if (!Array.isArray(entries)) continue;
    const isVirtual = /\b(docker|veth|br-|virbr|wsl|hyper-v|vethernet|vbox|virtualbox|vmware|tailscale|utun|tun|tap|loopback)\b/i.test(name);
    for (const info of entries) {
      if (!info || info.family !== 'IPv4' || info.internal) continue;
      const ip = String(info.address || '').trim();
      if (!ip || ip.startsWith('169.254.') || ip.startsWith('127.')) continue;
      ownIps.add(ip);
      const parts = ip.split('.');
      if (parts.length !== 4) continue;
      const prefix = `${parts[0]}.${parts[1]}.${parts[2]}`;
      // Prefer real LAN interfaces (Wi-Fi / Ethernet) over virtual/host-only adapters (VirtualBox 192.168.56.x, WSL, Docker)
      const looksVirtualIp = prefix === '192.168.56' || (Number(parts[0]) === 172 && Number(parts[1]) >= 17 && Number(parts[1]) <= 31);
      const priority = (isVirtual || looksVirtualIp) ? 2 : 1;
      const prev = subnets.get(prefix);
      if (!prev || priority < prev.priority) {
        subnets.set(prefix, { prefix, iface: name, ownIp: ip, priority });
      }
    }
  }

  const allSubnets = [...subnets.values()].sort((a, b) => a.priority - b.priority);
  const primaryOnly = allSubnets.filter((s) => s.priority === 1);
  const orderedSubnets = (primaryOnly.length ? primaryOnly : allSubnets).slice(0, 2);

  return { ownIps, subnets: orderedSubnets };
}

function getArpPeerIps(timeoutMs = 900) {
  return new Promise((resolve) => {
    const cmd = process.platform === 'win32' ? 'arp' : 'arp';
    const args = ['-a'];
    execFile(cmd, args, { timeout: timeoutMs, windowsHide: true }, (err, stdout) => {
      if (err || !stdout) return resolve([]);
      const ips = new Set();
      const matches = String(stdout).match(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g) || [];
      for (const ip of matches) {
        if (ip.startsWith('127.') || ip.startsWith('169.254.') || ip.startsWith('224.') || ip.startsWith('239.') || ip.endsWith('.255') || ip.endsWith('.0')) {
          continue;
        }
        // Only private RFC1918 + Tailscale CGNAT (100.64.0.0/10)
        const parts = ip.split('.').map(Number);
        if (parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) continue;
        const isPrivate =
          parts[0] === 10 ||
          (parts[0] === 192 && parts[1] === 168) ||
          (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) ||
          (parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127);
        if (isPrivate) ips.add(ip);
      }
      resolve([...ips]);
    });
  });
}

async function runPool(items, concurrency, fn) {
  const results = [];
  let idx = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (idx < items.length) {
      const cur = items[idx++];
      try {
        const r = await fn(cur);
        if (r) results.push(r);
      } catch {}
    }
  });
  await Promise.all(workers);
  return results;
}

/**
 * Discover Ollama instances on localhost and the local network (LAN).
 *
 * @param {object} [opts]
 * @param {number} [opts.port=11434]
 * @param {boolean} [opts.scanLan=true]
 * @param {string[]} [opts.extraUrls=[]]
 * @param {number} [opts.tcpTimeoutMs=420]
 * @returns {Promise<{ ok: boolean, servers: Array, scannedHosts: number, subnets: string[], elapsedMs: number }>}
 */
async function discoverOllamaServers({
  port = DEFAULT_PORT,
  scanLan = true,
  extraUrls = [],
  tcpTimeoutMs = 320,
} = {}) {
  const t0 = Date.now();
  const { ownIps, subnets } = getLocalIpv4Subnets();
  const found = [];
  const seenUrls = new Set();

  // 1. Check localhost & explicit/env URLs immediately
  const directCandidates = new Map();
  directCandidates.set(`http://127.0.0.1:${port}`, { host: '127.0.0.1', port, isLocal: true });

  const envHost = String(process.env.OLLAMA_HOST || '').trim();
  if (envHost) {
    const normalized = /^https?:\/\//i.test(envHost) ? envHost : `http://${envHost}`;
    try {
      const u = new URL(normalized);
      const uPort = Number(u.port) || port;
      const uBase = `${u.protocol}//${u.hostname}:${uPort}`;
      if (!directCandidates.has(uBase)) {
        directCandidates.set(uBase, {
          host: u.hostname,
          port: uPort,
          isLocal: u.hostname === '127.0.0.1' || u.hostname === 'localhost' || ownIps.has(u.hostname),
        });
      }
    } catch {}
  }

  for (const raw of extraUrls || []) {
    const s = String(raw || '').trim();
    if (!s || !/^https?:\/\//i.test(s)) continue;
    try {
      const u = new URL(s);
      const uPort = Number(u.port) || (u.protocol === 'https:' ? 443 : port);
      const uBase = `${u.protocol}//${u.hostname}${u.port ? `:${u.port}` : ''}`;
      if (!directCandidates.has(uBase)) {
        directCandidates.set(uBase, {
          host: u.hostname,
          port: uPort,
          isLocal: u.hostname === '127.0.0.1' || u.hostname === 'localhost' || ownIps.has(u.hostname),
        });
      }
    } catch {}
  }

  const directResults = await Promise.all(
    [...directCandidates.entries()].map(async ([url, meta]) => {
      const probe = await tcpProbe(meta.host, meta.port, 500);
      if (!probe.ok) return null;
      return inspectOllamaUrl(url, { isLocal: meta.isLocal, host: meta.host, port: meta.port, timeoutMs: 2000 });
    })
  );

  let localSignature = '';
  for (const r of directResults) {
    if (!r) continue;
    seenUrls.add(r.url);
    found.push(r);
    if (r.isLocal && !localSignature) {
      localSignature = `${r.version}|${r.models.map((m) => m.name).join(',')}`;
    }
  }

  // 2. Scan LAN peers (ARP table + /24 subnets)
  let scannedHosts = directCandidates.size;
  if (scanLan) {
    const arpIps = await getArpPeerIps();
    const candidateIps = new Set();

    // Prioritize ARP peers first (known live hosts on the network)
    for (const ip of arpIps) {
      if (!ownIps.has(ip)) candidateIps.add(ip);
    }

    // Add full /24 sweep for primary LAN subnets (skipping own IP, .0, .255)
    for (const sub of subnets) {
      for (let last = 1; last <= 254; last++) {
        const ip = `${sub.prefix}.${last}`;
        if (!ownIps.has(ip)) candidateIps.add(ip);
      }
    }

    const ipList = [...candidateIps];
    scannedHosts += ipList.length;

    // Fast parallel TCP connect probe on port 11434
    const openHosts = await runPool(ipList, 64, async (ip) => {
      const probe = await tcpProbe(ip, port, tcpTimeoutMs);
      return probe.ok ? ip : null;
    });

    // Verify open hosts speak the Ollama HTTP API
    const lanServers = await runPool(openHosts, 8, async (ip) => {
      const url = `http://${ip}:${port}`;
      if (seenUrls.has(url)) return null;
      return inspectOllamaUrl(url, { isLocal: false, host: ip, port, timeoutMs: 2500 });
    });

    for (const srv of lanServers) {
      if (!srv || seenUrls.has(srv.url)) continue;
      seenUrls.add(srv.url);
      found.push(srv);
    }
  }

  // Sort: local first, then by latency ascending
  found.sort((a, b) => {
    if (a.isLocal !== b.isLocal) return a.isLocal ? -1 : 1;
    return (a.latencyMs || 9999) - (b.latencyMs || 9999);
  });

  return {
    ok: true,
    servers: found,
    scannedHosts,
    subnets: subnets.map((s) => `${s.prefix}.0/24`),
    elapsedMs: Date.now() - t0,
  };
}

module.exports = {
  discoverOllamaServers,
  inspectOllamaUrl,
  tcpProbe,
  DEFAULT_PORT,
};
