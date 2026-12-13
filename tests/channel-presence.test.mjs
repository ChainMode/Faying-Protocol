import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { execFileSync } from "node:child_process";
import { createHash, createPrivateKey, createPublicKey, hkdfSync, randomBytes, sign } from "node:crypto";
import { fileURLToPath } from "node:url";
import {
  CHECKOUT_MODES,
  ChannelPeerLedger,
  ChannelPresenceClient,
  PRESENCE_WELL_KNOWN_PREFIX,
  PlatformPresenceDirectory,
  createAdmissionPolicyValidator,
  createHttpPresenceTarget,
  createPlatformPresenceHttpHandler,
  createPresenceDirectoryServer,
  presenceErrorCodes,
} from "../src/index.mjs";

const ED25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");
const ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";

function base32NoPad(bytes) {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const b of bytes) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

/**
 * Lightweight standalone mock matching `@ifay/fayid`'s `ChannelFacetVault` interface
 * (keeps faying-protocol tests zero-dependency & self-contained).
 */
function createTestFacetVault(masterSeed = Buffer.alloc(32, 0x55)) {
  const active = new Map();
  return {
    openPlatformFacet(platformId, { issuedAtSec = 1_700_000_000, ttlSec = 86_400 } = {}) {
      const norm = platformId.toLowerCase();
      if (active.has(norm)) return { ok: false, error: "CHANNEL_PLATFORM_ALREADY_ACTIVE" };
      const nonce = randomBytes(16).toString("hex");
      const seed = Buffer.from(hkdfSync("sha256", masterSeed, `channel:${norm}:${nonce}`, "ifay.fayid.channel-facet.v1", 32));
      let priv = createPrivateKey({ key: Buffer.concat([ED25519_PKCS8_PREFIX, seed]), format: "der", type: "pkcs8" });
      const spki = createPublicKey(priv).export({ format: "der", type: "spki" });
      const pubRaw = Buffer.from(spki.subarray(spki.length - 32));
      const channelId = `chn_${base32NoPad(createHash("sha256").update(pubRaw).digest())}`;
      let destroyed = false;
      const facet = {
        channelId,
        platformId: norm,
        publicKeyHex: pubRaw.toString("hex"),
        issuedAtSec,
        expiresAtSec: issuedAtSec + ttlSec,
        get destroyed() {
          return destroyed;
        },
        signPayload(bytes) {
          if (destroyed || !priv) throw new Error("CHANNEL_FACET_DESTROYED");
          return sign(null, Buffer.from(bytes), priv);
        },
        destroy() {
          seed.fill(0);
          priv = null;
          destroyed = true;
        },
      };
      active.set(norm, facet);
      return { ok: true, value: facet };
    },
    getActiveFacet(platformId) {
      const f = active.get(platformId.toLowerCase()) ?? null;
      return f && !f.destroyed ? f : null;
    },
    burnPlatformFacet(platformId) {
      const norm = platformId.toLowerCase();
      const f = active.get(norm);
      if (!f) return { ok: false, error: "CHANNEL_PLATFORM_NOT_FOUND" };
      f.destroy();
      active.delete(norm);
      return { ok: true, value: { channelId: f.channelId, platformId: norm } };
    },
  };
}

test("Registration-free Check-In, HIDE vs SEVER checkout, multi-channel OR reachability, and peer promotion", async () => {
  let clock = 1_700_000_000;
  const nowSec = () => clock;

  const jobBoard = new PlatformPresenceDirectory({
    platformId: "org_zhipin",
    admissionValidator: (core) => Boolean(core.admissionProof && core.admissionProof.verifiedHuman === true),
    nowSec,
  });
  const techCommunity = new PlatformPresenceDirectory({
    platformId: "org_rust-community",
    nowSec,
  });

  const vault = createTestFacetVault();
  const ledger = new ChannelPeerLedger();
  const client = new ChannelPresenceClient({ facetVault: vault, peerLedger: ledger, nowSec });

  // 1) Admission guard rejects check-in without required proof
  const rejected = await client.goOnlineOnPlatform({
    platformId: "org_zhipin",
    platformTarget: jobBoard,
    profileCard: { title: "Staff Rust Engineer", tags: ["rust", "distributed"] },
  });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.error, presenceErrorCodes.ADMISSION_REJECTED);

  // 2) Registration-free one-click Check-In succeeds with privacy boolean proof
  const onlineJob = await client.goOnlineOnPlatform({
    platformId: "org_zhipin",
    platformTarget: jobBoard,
    profileCard: { title: "Staff Rust Engineer", tags: ["rust", "distributed"] },
    contactEndpoint: "relay://zhipin.relay.example/inbox/1",
    ttlSec: 3600,
    admissionProof: { verifiedHuman: true, gmcTier: "active" },
  });
  assert.equal(onlineJob.ok, true);
  const jobChannelId = onlineJob.value.channelId;
  assert.equal(jobChannelId.startsWith("chn_"), true);

  // 1-platform-1-facet: cannot go online twice on the same platform
  const dupOnline = await client.goOnlineOnPlatform({
    platformId: "org_zhipin",
    platformTarget: jobBoard,
    profileCard: { title: "Duplicate Sockpuppet" },
    admissionProof: { verifiedHuman: true },
  });
  assert.equal(dupOnline.ok, false);
  assert.equal(dupOnline.error, presenceErrorCodes.PLATFORM_ALREADY_ONLINE);

  // Discoverable on job board
  const found = jobBoard.discover({ query: "rust", tags: ["distributed"] });
  assert.equal(found.length, 1);
  assert.equal(found[0].channelId, jobChannelId);

  // Also go online on tech community (different unlinkable chn_)
  const onlineCommunity = await client.goOnlineOnPlatform({
    platformId: "org_rust-community",
    platformTarget: techCommunity,
    profileCard: { bio: "Open source contributor", tags: ["rust"] },
  });
  assert.equal(onlineCommunity.ok, true);
  const communityChannelId = onlineCommunity.value.channelId;
  assert.notEqual(communityChannelId, jobChannelId);

  // 3) 3 peers connect via job board; Peer B ALSO connects via tech community
  ledger.establishChannelLink({ peerId: "hr_alice", channelId: jobChannelId, platformId: "org_zhipin" });
  ledger.establishChannelLink({ peerId: "recruiter_bob", channelId: jobChannelId, platformId: "org_zhipin" });
  ledger.establishChannelLink({ peerId: "recruiter_bob", channelId: communityChannelId, platformId: "org_rust-community" });
  ledger.establishChannelLink({ peerId: "interviewer_carol", channelId: jobChannelId, platformId: "org_zhipin" });

  // 4) HIDE checkout: delists from job board, keeps all 3 peers reachable
  const hideRes = await client.goOfflineFromPlatform({
    platformId: "org_zhipin",
    platformTarget: jobBoard,
    mode: CHECKOUT_MODES.HIDE,
  });
  assert.equal(hideRes.ok, true);
  assert.equal(hideRes.value.localKeyDestroyed, false);
  assert.equal(jobBoard.discover({ query: "rust" }).length, 0);
  assert.equal(ledger.isPeerReachable("hr_alice"), true);
  assert.equal(ledger.isPeerReachable("recruiter_bob"), true);
  assert.equal(ledger.isPeerReachable("interviewer_carol"), true);

  // 5) Promote interviewer_carol to a direct trusted channel BEFORE severing job board
  const directFacet = vault.openPlatformFacet("direct:trusted").value;
  const promo = ledger.promotePeerToChannel({
    peerId: "interviewer_carol",
    fromChannelId: jobChannelId,
    targetChannelId: directFacet.channelId,
    targetPlatformId: "direct:trusted",
  });
  assert.equal(promo.ok, true);

  // 6) SEVER checkout on job board: destroys local key & disconnects ONLY job-board-only peers
  const severRes = await client.goOfflineFromPlatform({
    platformId: "org_zhipin",
    platformTarget: jobBoard,
    mode: CHECKOUT_MODES.SEVER,
    reason: "accepted-offer",
  });
  assert.equal(severRes.ok, true);
  assert.equal(severRes.value.localKeyDestroyed, true);
  assert.deepEqual(severRes.value.severReport.fullyDisconnectedPeers, ["hr_alice"]);
  assert.deepEqual(
    severRes.value.severReport.retainedPeersViaOtherChannels.sort(),
    ["interviewer_carol", "recruiter_bob"],
  );

  // Verify exact reachability outcomes:
  assert.equal(ledger.isPeerReachable("hr_alice"), false);
  assert.equal(ledger.canAcceptOnChannel("hr_alice", jobChannelId), false);
  // Multi-channel OR: recruiter_bob still reachable via tech community, NOT via job board
  assert.equal(ledger.isPeerReachable("recruiter_bob"), true);
  assert.equal(ledger.canAcceptOnChannel("recruiter_bob", jobChannelId), false);
  assert.equal(ledger.canAcceptOnChannel("recruiter_bob", communityChannelId), true);
  // Promoted peer: interviewer_carol still reachable via direct:trusted, NOT via job board
  assert.equal(ledger.isPeerReachable("interviewer_carol"), true);
  assert.equal(ledger.canAcceptOnChannel("interviewer_carol", directFacet.channelId), true);
});

test("Sovereign unilateral SEVER: destroys local chn_ key & severs peers even when remote platform is down, and remote TTL auto-expires", async () => {
  let clock = 1_700_000_000;
  const nowSec = () => clock;

  const jobBoard = new PlatformPresenceDirectory({ platformId: "org_flaky-board", nowSec });
  const vault = createTestFacetVault(Buffer.alloc(32, 0x77));
  const ledger = new ChannelPeerLedger();
  const client = new ChannelPresenceClient({ facetVault: vault, peerLedger: ledger, nowSec });

  const online = await client.goOnlineOnPlatform({
    platformId: "org_flaky-board",
    platformTarget: jobBoard,
    profileCard: { title: "Designer" },
    ttlSec: 600,
  });
  assert.equal(online.ok, true);
  const chnId = online.value.channelId;
  ledger.establishChannelLink({ peerId: "spammer_x", channelId: chnId, platformId: "org_flaky-board" });

  // Simulate remote platform outage / refusal during SEVER checkout
  const brokenRemote = {
    async checkOut() {
      throw new Error("ECONNREFUSED: platform offline");
    },
  };

  const severRes = await client.goOfflineFromPlatform({
    platformId: "org_flaky-board",
    platformTarget: brokenRemote,
    mode: CHECKOUT_MODES.SEVER,
    reason: "emergency-sever",
  });

  // MUST succeed locally regardless of platform failure!
  assert.equal(severRes.ok, true);
  assert.equal(severRes.value.remoteCheckoutAck, false);
  assert.equal(severRes.value.localKeyDestroyed, true);
  assert.equal(vault.getActiveFacet("org_flaky-board"), null);
  assert.equal(ledger.isPeerReachable("spammer_x"), false);

  // Remote platform still shows listing until TTL expires, then auto-purges
  assert.equal(jobBoard.discover().length, 1);
  clock += 601;
  assert.equal(jobBoard.discover().length, 0);
});

test("HTTP /.well-known/ifay-presence endpoints reject root ID leakage and serve check-in/discover/checkout over loopback HTTP", async () => {
  const dir = new PlatformPresenceDirectory({ platformId: "org_http-board" });
  const server = http.createServer(createPlatformPresenceHttpHandler(dir));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}${PRESENCE_WELL_KNOWN_PREFIX}`;

  const httpRequest = (method, path, bodyObj) =>
    new Promise((resolve, reject) => {
      const payload = bodyObj ? Buffer.from(JSON.stringify(bodyObj), "utf8") : null;
      const req = http.request(
        `${base}${path}`,
        {
          method,
          headers: payload ? { "content-type": "application/json", "content-length": payload.length } : {},
        },
        (res) => {
          const chunks = [];
          res.on("data", (c) => chunks.push(c));
          res.on("end", () => resolve({ status: res.statusCode, json: JSON.parse(Buffer.concat(chunks).toString("utf8")) }));
        },
      );
      req.on("error", reject);
      if (payload) req.write(payload);
      req.end();
    });

  try {
    const vault = createTestFacetVault(Buffer.alloc(32, 0x88));
    const client = new ChannelPresenceClient({ facetVault: vault });
    const httpAdapter = {
      checkIn: async (env) => (await httpRequest("POST", "/checkin", env)).json,
      checkOut: async (env) => (await httpRequest("POST", "/checkout", env)).json,
    };

    // Rejects profileCard leaking plaintext ifay_ root ID
    const leakAttempt = await client.goOnlineOnPlatform({
      platformId: "org_http-board",
      platformTarget: httpAdapter,
      profileCard: { note: "my root is ifay_aaaaaaaaaaaaaaaaaaaaaaaaaaaa" },
    });
    assert.equal(leakAttempt.ok, false);
    assert.equal(leakAttempt.error, presenceErrorCodes.ROOT_ID_LEAKAGE_FORBIDDEN);

    // Clean check-in over HTTP
    const okIn = await client.goOnlineOnPlatform({
      platformId: "org_http-board",
      platformTarget: httpAdapter,
      profileCard: { title: "Protocol Architect", tags: ["ifay", "p2p"] },
    });
    assert.equal(okIn.ok, true);

    const disc = await httpRequest("GET", "/discover?q=architect&tags=ifay");
    assert.equal(disc.status, 200);
    assert.equal(disc.json.listings.length, 1);

    const out = await client.goOfflineFromPlatform({
      platformId: "org_http-board",
      platformTarget: httpAdapter,
      mode: CHECKOUT_MODES.SEVER,
    });
    assert.equal(out.ok, true);
    assert.equal(out.value.remoteCheckoutAck, true);
    assert.equal(out.value.localKeyDestroyed, true);

    const discAfter = await httpRequest("GET", "/discover");
    assert.equal(discAfter.json.listings.length, 0);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("Reference Presence Directory Server, createHttpPresenceTarget, GMChain MeriToken admissionProof, and CLI demo", async () => {
  const admissionValidator = createAdmissionPolicyValidator({
    minMeritMicro: 5_000_000,
    requiredBooleanClaims: ["verified_human_prime"],
  });
  const srv = createPresenceDirectoryServer({
    platformId: "org_open-board",
    host: "127.0.0.1",
    port: 0,
    admissionValidator,
  });
  const info = await srv.listen();
  try {
    const target = createHttpPresenceTarget(info.url);
    const vault = createTestFacetVault(Buffer.alloc(32, 0x91));
    const client = new ChannelPresenceClient({ facetVault: vault });

    // 1. Missing admissionProof -> ADMISSION_REJECTED
    const deniedMissing = await client.goOnlineOnPlatform({
      platformId: "org_open-board",
      platformTarget: target,
      profileCard: { title: "Unverified Bot" },
    });
    assert.equal(deniedMissing.ok, false);
    assert.equal(deniedMissing.error, presenceErrorCodes.ADMISSION_REJECTED);

    // 2. Insufficient GMChain MeriToken -> ADMISSION_REJECTED
    const deniedLowMerit = await client.goOnlineOnPlatform({
      platformId: "org_open-board",
      platformTarget: target,
      profileCard: { title: "Low Merit User" },
      admissionProof: {
        meritMicro: 1_000_000,
        booleanClaims: { verified_human_prime: true },
      },
    });
    assert.equal(deniedLowMerit.ok, false);
    assert.equal(deniedLowMerit.error, presenceErrorCodes.ADMISSION_REJECTED);

    // 3. Valid non-monetary MeriToken + boolean claim -> ONLINE
    const accepted = await client.goOnlineOnPlatform({
      platformId: "org_open-board",
      platformTarget: target,
      profileCard: { title: "Verified Engineer", tags: ["ifay", "presence"] },
      admissionProof: {
        meritMicro: 8_500_000,
        booleanClaims: { verified_human_prime: true },
      },
    });
    assert.equal(accepted.ok, true);

    const found = await target.discover({ query: "verified", tags: ["presence"] });
    assert.equal(found.ok, true);
    assert.equal(found.listings.length, 1);

    const sever = await client.goOfflineFromPlatform({
      platformId: "org_open-board",
      platformTarget: target,
      mode: CHECKOUT_MODES.SEVER,
    });
    assert.equal(sever.ok, true);
    assert.equal(sever.value.remoteCheckoutAck, true);
  } finally {
    await srv.close();
  }

  // 4. Standalone CLI demo binary executes cleanly end-to-end
  const cliPath = fileURLToPath(new URL("../bin/faying-presence-directory.mjs", import.meta.url));
  const cliOut = JSON.parse(execFileSync(process.execPath, [cliPath, "demo"], { encoding: "utf8" }));
  assert.equal(cliOut.ok, true);
  assert.equal(cliOut.checkedInChannelId.startsWith("chn_"), true);
  assert.equal(cliOut.severLocalKeyDestroyed, true);
  assert.equal(cliOut.discoveredCountAfterSever, 0);
});
