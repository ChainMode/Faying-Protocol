#!/usr/bin/env node
import { createHash, createPrivateKey, createPublicKey, hkdfSync, randomBytes, sign } from "node:crypto";
import {
  CHECKOUT_MODES,
  ChannelPresenceClient,
  createAdmissionPolicyValidator,
  createHttpPresenceTarget,
  createPresenceDirectoryServer,
} from "../src/channel-presence.mjs";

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

function createLocalDemoVault(masterSeed = Buffer.alloc(32, 0x42)) {
  const active = new Map();
  return {
    openPlatformFacet(platformId, { issuedAtSec = Math.floor(Date.now() / 1000), ttlSec = 3600 } = {}) {
      const norm = platformId.trim().toLowerCase();
      if (active.has(norm)) return { ok: false, error: "CHANNEL_PLATFORM_ALREADY_ACTIVE" };
      const nonceHex = randomBytes(16).toString("hex");
      const derived = Buffer.from(
        hkdfSync(
          "sha256",
          masterSeed,
          Buffer.from(`channel:${norm}:${nonceHex}`, "utf8"),
          Buffer.from("ifay.fayid.channel-facet.v1|ifay_demoprime234567abcdefghij", "utf8"),
          32,
        ),
      );
      let priv = createPrivateKey({
        key: Buffer.concat([ED25519_PKCS8_PREFIX, derived]),
        format: "der",
        type: "pkcs8",
      });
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
          derived.fill(0);
          priv = null;
          destroyed = true;
        },
      };
      active.set(norm, facet);
      return { ok: true, value: facet };
    },
    getActiveFacet(platformId) {
      const f = active.get(String(platformId ?? "").trim().toLowerCase());
      return f && !f.destroyed ? f : null;
    },
    burnPlatformFacet(platformId) {
      const norm = String(platformId ?? "").trim().toLowerCase();
      const f = active.get(norm);
      if (!f) return { ok: false, error: "CHANNEL_PLATFORM_NOT_FOUND" };
      f.destroy();
      active.delete(norm);
      return { ok: true, value: { channelId: f.channelId, platformId: norm } };
    },
  };
}

function getArg(args, flag, fallback = null) {
  const idx = args.indexOf(flag);
  return idx !== -1 && idx + 1 < args.length ? args[idx + 1] : fallback;
}

async function runCli() {
  const args = process.argv.slice(2);
  const sub = args[0] ?? "help";

  if (sub === "help" || sub === "--help" || sub === "-h") {
    console.log(
      [
        "Usage: faying-presence-directory <serve|demo> [options]",
        "",
        "De-privileged open Reference Presence Directory server (/.well-known/ifay-presence/*).",
        "",
        "Commands:",
        "  serve   Start an HTTP Reference Presence Directory for registration-free iFay Check-In",
        "          --platform <id>         Platform identifier (default: org_open-directory)",
        "          --host <addr>           Bind address (default: 127.0.0.1)",
        "          --port <port>           Bind port (default: 4790)",
        "          --min-merit-mu <num>    Optional minimum GMChain MeriToken (μ) required on Check-In",
        "          --require-claim <csv>   Optional privacy-boolean claim(s) required on Check-In",
        "  demo    Run an ephemeral live HTTP directory + registration-free Check-In/Discover/SEVER walkthrough",
      ].join("\n"),
    );
    return;
  }

  if (sub === "serve") {
    const platformId = getArg(args, "--platform", "org_open-directory");
    const host = getArg(args, "--host", "127.0.0.1");
    const port = Number(getArg(args, "--port", "4790"));
    const minMeritMu = Number(getArg(args, "--min-merit-mu", "0"));
    const claimsCsv = getArg(args, "--require-claim", "");
    const requiredBooleanClaims = claimsCsv
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);

    const admissionValidator = createAdmissionPolicyValidator({
      minMeritMicro: Math.round(minMeritMu * 1_000_000),
      requiredBooleanClaims,
    });

    const srv = createPresenceDirectoryServer({
      platformId,
      host,
      port,
      admissionValidator,
    });
    const info = await srv.listen();
    console.log(
      JSON.stringify({
        ok: true,
        event: "presence_directory_listening",
        url: info.url,
        platformId: info.platformId,
        endpoints: [
          `${info.url}/.well-known/ifay-presence/checkin`,
          `${info.url}/.well-known/ifay-presence/renew`,
          `${info.url}/.well-known/ifay-presence/checkout`,
          `${info.url}/.well-known/ifay-presence/discover`,
          `${info.url}/health`,
        ],
      }),
    );
    return;
  }

  if (sub === "demo") {
    const admissionValidator = createAdmissionPolicyValidator({
      minMeritMicro: 5_000_000, // 5 μ on GMChain
      requiredBooleanClaims: ["verified_human_prime"],
    });
    const srv = createPresenceDirectoryServer({
      platformId: "org_zhipin-open",
      host: "127.0.0.1",
      port: 0,
      admissionValidator,
    });
    const info = await srv.listen();
    try {
      const target = createHttpPresenceTarget(info.url);
      const client = new ChannelPresenceClient({ facetVault: createLocalDemoVault() });

      const online = await client.goOnlineOnPlatform({
        platformId: "org_zhipin-open",
        platformTarget: target,
        profileCard: { title: "Robotics & Protocol Architect", tags: ["rust", "ifay", "c99"] },
        admissionProof: {
          meritMicro: 12_000_000,
          booleanClaims: { verified_human_prime: true },
        },
        ttlSec: 3600,
      });
      const discovered = await target.discover({ query: "robotics", tags: ["rust"] });
      const sever = await client.goOfflineFromPlatform({
        platformId: "org_zhipin-open",
        platformTarget: target,
        mode: CHECKOUT_MODES.SEVER,
        reason: "demo-complete",
      });
      const afterSever = await target.discover();

      console.log(
        JSON.stringify(
          {
            ok: online.ok && discovered.listings?.length === 1 && sever.ok && afterSever.listings?.length === 0,
            directoryUrl: info.url,
            checkedInChannelId: online.value?.channelId,
            discoveredCountWhileOnline: discovered.listings?.length ?? 0,
            severLocalKeyDestroyed: sever.value?.localKeyDestroyed,
            discoveredCountAfterSever: afterSever.listings?.length ?? 0,
          },
          null,
          2,
        ),
      );
    } finally {
      await srv.close();
    }
    return;
  }

  console.error(`Unknown subcommand: ${sub}`);
  process.exitCode = 1;
}

runCli();
