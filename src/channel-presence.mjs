import http from "node:http";
import https from "node:https";
import { createHash, createPublicKey, verify } from "node:crypto";
import { ChannelPeerLedger } from "./channel-peer-ledger.mjs";

export const PRESENCE_PROTOCOL_VERSION = "1.0";
export const PRESENCE_DOMAIN = "ifay.faying.channel-presence.v1";
export const PRESENCE_WELL_KNOWN_PREFIX = "/.well-known/ifay-presence";

export const CHECKOUT_MODES = Object.freeze({
  HIDE: "HIDE",
  SEVER: "SEVER",
});

export const presenceErrorCodes = Object.freeze({
  INVALID_CHANNEL_ID: "INVALID_CHANNEL_ID",
  ROOT_ID_LEAKAGE_FORBIDDEN: "ROOT_ID_LEAKAGE_FORBIDDEN",
  SIGNATURE_INVALID: "SIGNATURE_INVALID",
  ADMISSION_REJECTED: "ADMISSION_REJECTED",
  LEASE_INVALID: "LEASE_INVALID",
  LISTING_NOT_FOUND: "LISTING_NOT_FOUND",
  PLATFORM_ALREADY_ONLINE: "PLATFORM_ALREADY_ONLINE",
  PLATFORM_NOT_ONLINE: "PLATFORM_NOT_ONLINE",
  INVALID_CHECKOUT_MODE: "INVALID_CHECKOUT_MODE",
});

const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
const RFC4648_ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";
const CHANNEL_ID_RE = /^chn_[a-z2-7]{16,64}$/;
const FORBIDDEN_ROOT_ID_RE = /\b(hid|ifay)_[a-z2-7]{16,}\b/i;

function base32EncodeNoPad(bytes) {
  let bits = 0;
  let value = 0;
  let output = "";
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      output += RFC4648_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    output += RFC4648_ALPHABET[(value << (5 - bits)) & 31];
  }
  return output;
}

function canonicalizeJcs(value) {
  if (value === null || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new TypeError("Non-finite number in JCS");
    return Object.is(value, -0) ? "0" : JSON.stringify(value);
  }
  if (typeof value === "string") return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalizeJcs(item === undefined ? null : item)).join(",")}]`;
  }
  if (typeof value === "object") {
    const keys = Object.keys(value)
      .filter((k) => value[k] !== undefined)
      .sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalizeJcs(value[k])}`).join(",")}}`;
  }
  throw new TypeError(`Unsupported JCS type: ${typeof value}`);
}

function containsForbiddenRootId(value) {
  if (typeof value === "string") return FORBIDDEN_ROOT_ID_RE.test(value);
  if (Array.isArray(value)) return value.some(containsForbiddenRootId);
  if (value && typeof value === "object") return Object.values(value).some(containsForbiddenRootId);
  return false;
}

function verifySelfCertifyingChannelSignature(channelId, channelPublicKeyHex, coreObj, signatureHex) {
  if (typeof channelId !== "string" || !CHANNEL_ID_RE.test(channelId.trim().toLowerCase())) {
    return { ok: false, error: presenceErrorCodes.INVALID_CHANNEL_ID };
  }
  if (typeof channelPublicKeyHex !== "string" || !/^[0-9a-f]{64}$/i.test(channelPublicKeyHex)) {
    return { ok: false, error: presenceErrorCodes.SIGNATURE_INVALID };
  }
  const normId = channelId.trim().toLowerCase();
  const pubRaw = Buffer.from(channelPublicKeyHex, "hex");
  const expectedId = `chn_${base32EncodeNoPad(createHash("sha256").update(pubRaw).digest())}`;
  if (expectedId !== normId) {
    return { ok: false, error: presenceErrorCodes.INVALID_CHANNEL_ID };
  }

  try {
    const pubKey = createPublicKey({
      key: Buffer.concat([ED25519_SPKI_PREFIX, pubRaw]),
      format: "der",
      type: "spki",
    });
    const payload = Buffer.from(canonicalizeJcs(coreObj), "utf8");
    const sigBuf = Buffer.from(String(signatureHex ?? ""), "hex");
    if (!verify(null, payload, pubKey, sigBuf)) {
      return { ok: false, error: presenceErrorCodes.SIGNATURE_INVALID };
    }
    return { ok: true, value: { channelId: normId, channelPublicKeyHex: channelPublicKeyHex.toLowerCase() } };
  } catch {
    return { ok: false, error: presenceErrorCodes.SIGNATURE_INVALID };
  }
}

/**
 * Registration-free third-party Platform Presence Directory.
 *
 * Any third-party platform (job board, community, marketplace) can embed this directory to let
 * iFays go online with ZERO account registration or passwords:
 * - `checkIn(envelope)`: verifies `chn_` self-certifying signature + optional admission policy, lists immediately.
 * - `renew(envelope)`: extends lease TTL or updates profile card.
 * - `checkOut(envelope)`: removes listing on HIDE or SEVER.
 * - `discover({ query, tags, nowSec })`: returns currently online, non-expired listings.
 */
export class PlatformPresenceDirectory {
  constructor({
    platformId,
    maxTtlSec = 86_400 * 7,
    admissionValidator = null,
    nowSec = () => Math.floor(Date.now() / 1000),
  }) {
    if (typeof platformId !== "string" || platformId.trim().length === 0) {
      throw new Error("PlatformPresenceDirectory requires a non-empty platformId");
    }
    this.platformId = platformId.trim().toLowerCase();
    this.maxTtlSec = maxTtlSec;
    this.admissionValidator = admissionValidator;
    this._nowSec = nowSec;
    /** @type {Map<string, Record<string, unknown>>} */
    this._listings = new Map();
  }

  /**
   * Registration-free Check-In: verifies self-certifying `chn_` signature and publishes listing.
   */
  checkIn(envelope, nowSec = this._nowSec()) {
    if (!envelope || typeof envelope !== "object") {
      return { ok: false, error: presenceErrorCodes.LEASE_INVALID };
    }
    const { signatureHex, ...core } = envelope;
    if (
      core.domain !== PRESENCE_DOMAIN ||
      core.action !== "CHECK_IN" ||
      String(core.platformId ?? "").toLowerCase() !== this.platformId
    ) {
      return { ok: false, error: presenceErrorCodes.LEASE_INVALID };
    }
    if (containsForbiddenRootId(core)) {
      return { ok: false, error: presenceErrorCodes.ROOT_ID_LEAKAGE_FORBIDDEN };
    }
    if (
      typeof core.ttlSec !== "number" ||
      !Number.isFinite(core.ttlSec) ||
      core.ttlSec <= 0 ||
      core.ttlSec > this.maxTtlSec
    ) {
      return { ok: false, error: presenceErrorCodes.LEASE_INVALID };
    }

    const sigCheck = verifySelfCertifyingChannelSignature(
      core.channelId,
      core.channelPublicKeyHex,
      core,
      signatureHex,
    );
    if (!sigCheck.ok) return sigCheck;

    if (typeof this.admissionValidator === "function") {
      const admitted = this.admissionValidator(core);
      if (admitted === false || (admitted && admitted.ok === false)) {
        return {
          ok: false,
          error: presenceErrorCodes.ADMISSION_REJECTED,
          reason: admitted && admitted.reason ? admitted.reason : "admission policy rejected",
        };
      }
    }

    const expiresAtSec = nowSec + core.ttlSec;
    const listing = {
      channelId: sigCheck.value.channelId,
      channelPublicKeyHex: sigCheck.value.channelPublicKeyHex,
      platformId: this.platformId,
      profileCard: core.profileCard ?? {},
      contactEndpoint: core.contactEndpoint ?? null,
      checkedInAtSec: nowSec,
      expiresAtSec,
    };
    this._listings.set(listing.channelId, listing);

    return {
      ok: true,
      value: {
        status: "ONLINE",
        platformId: this.platformId,
        channelId: listing.channelId,
        checkedInAtSec: nowSec,
        expiresAtSec,
      },
    };
  }

  /**
   * Renews lease TTL and optionally updates profileCard/contactEndpoint for an online `chn_`.
   */
  renew(envelope, nowSec = this._nowSec()) {
    if (!envelope || typeof envelope !== "object") {
      return { ok: false, error: presenceErrorCodes.LEASE_INVALID };
    }
    const { signatureHex, ...core } = envelope;
    if (
      core.domain !== PRESENCE_DOMAIN ||
      core.action !== "RENEW" ||
      String(core.platformId ?? "").toLowerCase() !== this.platformId
    ) {
      return { ok: false, error: presenceErrorCodes.LEASE_INVALID };
    }
    if (containsForbiddenRootId(core)) {
      return { ok: false, error: presenceErrorCodes.ROOT_ID_LEAKAGE_FORBIDDEN };
    }
    const existing = this._listings.get(String(core.channelId ?? "").toLowerCase());
    if (!existing || existing.expiresAtSec <= nowSec) {
      return { ok: false, error: presenceErrorCodes.LISTING_NOT_FOUND };
    }
    const sigCheck = verifySelfCertifyingChannelSignature(
      core.channelId,
      existing.channelPublicKeyHex,
      core,
      signatureHex,
    );
    if (!sigCheck.ok) return sigCheck;

    const ttlSec = Math.min(core.ttlSec ?? this.maxTtlSec, this.maxTtlSec);
    if (typeof ttlSec !== "number" || ttlSec <= 0) {
      return { ok: false, error: presenceErrorCodes.LEASE_INVALID };
    }

    existing.expiresAtSec = nowSec + ttlSec;
    if (core.profileCard) existing.profileCard = core.profileCard;
    if (core.contactEndpoint !== undefined) existing.contactEndpoint = core.contactEndpoint;

    return {
      ok: true,
      value: {
        status: "RENEWED",
        platformId: this.platformId,
        channelId: existing.channelId,
        expiresAtSec: existing.expiresAtSec,
      },
    };
  }

  /**
   * Removes an online `chn_` listing cleanly (HIDE or SEVER).
   */
  checkOut(envelope, nowSec = this._nowSec()) {
    if (!envelope || typeof envelope !== "object") {
      return { ok: false, error: presenceErrorCodes.LEASE_INVALID };
    }
    const { signatureHex, ...core } = envelope;
    if (
      core.domain !== PRESENCE_DOMAIN ||
      core.action !== "CHECK_OUT" ||
      String(core.platformId ?? "").toLowerCase() !== this.platformId
    ) {
      return { ok: false, error: presenceErrorCodes.LEASE_INVALID };
    }
    if (core.mode !== CHECKOUT_MODES.HIDE && core.mode !== CHECKOUT_MODES.SEVER) {
      return { ok: false, error: presenceErrorCodes.INVALID_CHECKOUT_MODE };
    }
    const normId = String(core.channelId ?? "").toLowerCase();
    const existing = this._listings.get(normId);
    if (!existing) {
      return { ok: false, error: presenceErrorCodes.LISTING_NOT_FOUND };
    }

    const sigCheck = verifySelfCertifyingChannelSignature(
      normId,
      existing.channelPublicKeyHex,
      core,
      signatureHex,
    );
    if (!sigCheck.ok) return sigCheck;

    this._listings.delete(normId);
    return {
      ok: true,
      value: {
        status: "OFFLINE",
        mode: core.mode,
        platformId: this.platformId,
        channelId: normId,
        checkedOutAtSec: nowSec,
      },
    };
  }

  /**
   * Searches currently active (non-expired) listings on this platform.
   */
  discover({ query = "", tags = [], nowSec = this._nowSec() } = {}) {
    const q = String(query ?? "").trim().toLowerCase();
    const reqTags = (tags ?? []).map((t) => String(t).trim().toLowerCase()).filter(Boolean);

    const results = [];
    for (const [channelId, listing] of this._listings.entries()) {
      if (listing.expiresAtSec <= nowSec) {
        this._listings.delete(channelId);
        continue;
      }
      const card = listing.profileCard ?? {};
      if (reqTags.length > 0) {
        const cardTags = new Set(
          (Array.isArray(card.tags) ? card.tags : []).map((t) => String(t).trim().toLowerCase()),
        );
        if (!reqTags.every((t) => cardTags.has(t))) continue;
      }
      if (q.length > 0) {
        const haystack = JSON.stringify(card).toLowerCase();
        if (!haystack.includes(q)) continue;
      }
      results.push({ ...listing });
    }
    return results;
  }
}

/**
 * Node HTTP request handler exposing the 3 standard registration-free presence endpoints:
 * - POST /.well-known/ifay-presence/checkin
 * - POST /.well-known/ifay-presence/renew
 * - POST /.well-known/ifay-presence/checkout
 * - GET  /.well-known/ifay-presence/discover
 */
export function createPlatformPresenceHttpHandler(directory) {
  return async function handlePresenceRequest(req, res) {
    const urlObj = new URL(req.url || "/", "http://127.0.0.1");
    const pathname = urlObj.pathname;

    const sendJson = (status, body) => {
      res.statusCode = status;
      res.setHeader("content-type", "application/json; charset=utf-8");
      res.end(JSON.stringify(body));
    };

    if (req.method === "GET" && pathname === `${PRESENCE_WELL_KNOWN_PREFIX}/discover`) {
      const query = urlObj.searchParams.get("q") ?? "";
      const tags = (urlObj.searchParams.get("tags") ?? "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      return sendJson(200, { ok: true, listings: directory.discover({ query, tags }) });
    }

    if (req.method !== "POST") {
      return sendJson(405, { ok: false, error: "METHOD_NOT_ALLOWED" });
    }

    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    let body;
    try {
      body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
    } catch {
      return sendJson(400, { ok: false, error: presenceErrorCodes.LEASE_INVALID });
    }

    if (pathname === `${PRESENCE_WELL_KNOWN_PREFIX}/checkin`) {
      const r = directory.checkIn(body);
      return sendJson(r.ok ? 200 : 400, r);
    }
    if (pathname === `${PRESENCE_WELL_KNOWN_PREFIX}/renew`) {
      const r = directory.renew(body);
      return sendJson(r.ok ? 200 : 400, r);
    }
    if (pathname === `${PRESENCE_WELL_KNOWN_PREFIX}/checkout`) {
      const r = directory.checkOut(body);
      return sendJson(r.ok ? 200 : 400, r);
    }

    return sendJson(404, { ok: false, error: "NOT_FOUND" });
  };
}

/**
 * iFay-side Presence & Channel Lifecycle Coordinator.
 *
 * Binds:
 * - A 1-platform-1-facet vault (`ChannelFacetVault` from `@ifay/fayid`, or any compatible vault)
 * - A `ChannelPeerLedger` tracking channel provenance & multi-channel OR reachability
 *
 * Guarantees:
 * 1. Strictly 1 active `chn_` facet per platform.
 * 2. Registration-free one-click Check-In on any platform supporting the protocol.
 * 3. Two-tier Check-Out:
 *    - `HIDE`: delists from platform, preserves existing peer connections.
 *    - `SEVER`: ALWAYS destroys the local `chn_` key and severs channel peers IMMEDIATELY,
 *      even if the remote platform is unreachable, times out, or refuses checkout!
 */
export class ChannelPresenceClient {
  constructor({ facetVault, peerLedger = new ChannelPeerLedger(), nowSec = () => Math.floor(Date.now() / 1000) }) {
    if (!facetVault || typeof facetVault.openPlatformFacet !== "function") {
      throw new Error("ChannelPresenceClient requires a compatible ChannelFacetVault");
    }
    this.facetVault = facetVault;
    this.peerLedger = peerLedger;
    this._nowSec = nowSec;
    /** @type {Map<string, { platformId: string; channelId: string; status: "ONLINE" | "HIDDEN"; expiresAtSec: number }>} */
    this._sessions = new Map();
  }

  /**
   * Brings the iFay online on a platform without registration (1-platform-1-facet).
   * `platformTarget` can be an in-process `PlatformPresenceDirectory` or a custom async `{ checkIn, renew, checkOut }` adapter.
   */
  async goOnlineOnPlatform({
    platformId,
    platformTarget,
    profileCard = {},
    contactEndpoint = null,
    ttlSec = 86_400,
    admissionProof = null,
    nowSec = this._nowSec(),
  }) {
    const normPlatform = String(platformId ?? "").trim().toLowerCase();
    if (!normPlatform) {
      return { ok: false, error: presenceErrorCodes.LEASE_INVALID };
    }
    const existingSession = this._sessions.get(normPlatform);
    if (existingSession && existingSession.status === "ONLINE") {
      return { ok: false, error: presenceErrorCodes.PLATFORM_ALREADY_ONLINE };
    }

    // Reuse active facet if previously HIDDEN, otherwise derive a fresh 1-platform-1-facet chn_
    let facet = this.facetVault.getActiveFacet(normPlatform);
    let newlyOpened = false;
    if (!facet) {
      const opened = this.facetVault.openPlatformFacet(normPlatform, { issuedAtSec: nowSec, ttlSec });
      if (!opened.ok) return opened;
      facet = opened.value;
      newlyOpened = true;
    }

    const core = {
      version: PRESENCE_PROTOCOL_VERSION,
      domain: PRESENCE_DOMAIN,
      action: "CHECK_IN",
      platformId: normPlatform,
      channelId: facet.channelId,
      channelPublicKeyHex: facet.publicKeyHex,
      profileCard,
      contactEndpoint,
      ttlSec,
      ...(admissionProof ? { admissionProof } : {}),
      issuedAtSec: nowSec,
    };
    const signatureHex = Buffer.from(
      facet.signPayload(Buffer.from(canonicalizeJcs(core), "utf8")),
    ).toString("hex");
    const envelope = { ...core, signatureHex };

    let remoteRes;
    try {
      remoteRes = await platformTarget.checkIn(envelope, nowSec);
    } catch (err) {
      if (newlyOpened) this.facetVault.burnPlatformFacet(normPlatform, { reason: "checkin-transport-failed", nowSec });
      return { ok: false, error: "PLATFORM_UNREACHABLE", detail: String(err?.message ?? err) };
    }

    if (!remoteRes || !remoteRes.ok) {
      if (newlyOpened) this.facetVault.burnPlatformFacet(normPlatform, { reason: "checkin-rejected", nowSec });
      return remoteRes ?? { ok: false, error: presenceErrorCodes.LEASE_INVALID };
    }

    this._sessions.set(normPlatform, {
      platformId: normPlatform,
      channelId: facet.channelId,
      status: "ONLINE",
      expiresAtSec: remoteRes.value.expiresAtSec,
    });

    return {
      ok: true,
      value: {
        platformId: normPlatform,
        channelId: facet.channelId,
        channelPublicKeyHex: facet.publicKeyHex,
        expiresAtSec: remoteRes.value.expiresAtSec,
        status: "ONLINE",
      },
    };
  }

  /**
   * Takes the iFay offline from a platform.
   *
   * - `mode = "HIDE"`: delists from platform while preserving active `chn_` and existing peer links.
   * - `mode = "SEVER"`: attempts signed remote checkout, then UNCONDITIONALLY destroys the local
   *   `chn_` private key and severs all peers acquired on this channel (sovereign unilateral disconnect).
   */
  async goOfflineFromPlatform({
    platformId,
    platformTarget = null,
    mode = CHECKOUT_MODES.HIDE,
    reason = "user-requested-offline",
    nowSec = this._nowSec(),
  }) {
    if (mode !== CHECKOUT_MODES.HIDE && mode !== CHECKOUT_MODES.SEVER) {
      return { ok: false, error: presenceErrorCodes.INVALID_CHECKOUT_MODE };
    }
    const normPlatform = String(platformId ?? "").trim().toLowerCase();
    const facet = this.facetVault.getActiveFacet(normPlatform);
    if (!facet) {
      return { ok: false, error: presenceErrorCodes.PLATFORM_NOT_ONLINE };
    }

    const channelId = facet.channelId;
    let remoteCheckoutAck = false;
    let remoteError = null;

    // Best-effort signed checkout notification BEFORE burning the local key
    if (platformTarget && typeof platformTarget.checkOut === "function") {
      const core = {
        version: PRESENCE_PROTOCOL_VERSION,
        domain: PRESENCE_DOMAIN,
        action: "CHECK_OUT",
        platformId: normPlatform,
        channelId,
        mode,
        reason,
        issuedAtSec: nowSec,
      };
      const signatureHex = Buffer.from(
        facet.signPayload(Buffer.from(canonicalizeJcs(core), "utf8")),
      ).toString("hex");
      try {
        const res = await platformTarget.checkOut({ ...core, signatureHex }, nowSec);
        remoteCheckoutAck = Boolean(res && res.ok);
        if (!remoteCheckoutAck) remoteError = res?.error ?? "REMOTE_CHECKOUT_REJECTED";
      } catch (err) {
        remoteCheckoutAck = false;
        remoteError = String(err?.message ?? err);
      }
    }

    if (mode === CHECKOUT_MODES.HIDE) {
      const session = this._sessions.get(normPlatform);
      if (session) session.status = "HIDDEN";
      return {
        ok: true,
        value: {
          platformId: normPlatform,
          channelId,
          mode: CHECKOUT_MODES.HIDE,
          remoteCheckoutAck,
          remoteError,
          localKeyDestroyed: false,
          severReport: null,
        },
      };
    }

    // mode === "SEVER": Mandatory immediate local key destruction + peer sever regardless of remote outcome
    const burnRes = this.facetVault.burnPlatformFacet(normPlatform, { reason, nowSec });
    const severRes = this.peerLedger.severChannel(channelId, { reason, nowSec });
    this._sessions.delete(normPlatform);

    return {
      ok: true,
      value: {
        platformId: normPlatform,
        channelId,
        mode: CHECKOUT_MODES.SEVER,
        remoteCheckoutAck,
        remoteError,
        localKeyDestroyed: Boolean(burnRes.ok),
        severReport: severRes.ok ? severRes.value : null,
      },
    };
  }
}

/**
 * Reusable anti-spam & compliance Admission Policy Validator for third-party Presence Directories.
 *
 * Supports:
 * - Minimum non-monetary GMChain `MeriToken` (`μ` in micro-units, `SCALE = 1_000_000`) threshold (`minMeritMicro`)
 * - Required privacy-preserving boolean claims (`requiredBooleanClaims`, e.g. `["verified_human_prime"]`)
 * - Optional Ed25519 oracle attestation verification (`trustedOraclePublicKeyHex`) bound to `(channelId, platformId)`
 */
export function createAdmissionPolicyValidator({
  minMeritMicro = 0,
  requiredBooleanClaims = [],
  trustedOraclePublicKeyHex = null,
  nowSec = () => Math.floor(Date.now() / 1000),
} = {}) {
  const reqClaims = Array.from(new Set((requiredBooleanClaims ?? []).map((c) => String(c).trim()).filter(Boolean)));
  const normOracleHex =
    typeof trustedOraclePublicKeyHex === "string" && /^[0-9a-f]{64}$/i.test(trustedOraclePublicKeyHex.trim())
      ? trustedOraclePublicKeyHex.trim().toLowerCase()
      : null;

  return function validateAdmission(core) {
    if (minMeritMicro <= 0 && reqClaims.length === 0 && !normOracleHex) {
      return { ok: true };
    }
    const proof = core?.admissionProof;
    if (!proof || typeof proof !== "object") {
      return { ok: false, reason: "missing admissionProof" };
    }
    if (containsForbiddenRootId(proof)) {
      return { ok: false, reason: "admissionProof must not expose plaintext hid_ or ifay_" };
    }
    const now = nowSec();
    if (typeof proof.expiresAtSec === "number" && proof.expiresAtSec <= now) {
      return { ok: false, reason: "admissionProof expired" };
    }
    if (minMeritMicro > 0) {
      const meritMicro = typeof proof.meritMicro === "number" ? proof.meritMicro : -1;
      if (!Number.isFinite(meritMicro) || meritMicro < minMeritMicro) {
        return { ok: false, reason: `insufficient GMChain MeriToken (${meritMicro} < ${minMeritMicro})` };
      }
    }
    if (reqClaims.length > 0) {
      const claims = proof.booleanClaims && typeof proof.booleanClaims === "object" ? proof.booleanClaims : {};
      for (const claim of reqClaims) {
        if (claims[claim] !== true) {
          return { ok: false, reason: `missing required boolean claim: ${claim}` };
        }
      }
    }
    if (normOracleHex) {
      try {
        const { oracleSignatureHex, ...proofCore } = proof;
        if (
          String(proofCore.channelId ?? "").toLowerCase() !== String(core.channelId ?? "").toLowerCase() ||
          String(proofCore.platformId ?? "").toLowerCase() !== String(core.platformId ?? "").toLowerCase()
        ) {
          return { ok: false, reason: "admissionProof channel/platform binding mismatch" };
        }
        const pubKey = createPublicKey({
          key: Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(normOracleHex, "hex")]),
          format: "der",
          type: "spki",
        });
        const valid = verify(
          null,
          Buffer.from(canonicalizeJcs(proofCore), "utf8"),
          pubKey,
          Buffer.from(String(oracleSignatureHex ?? ""), "hex"),
        );
        if (!valid) {
          return { ok: false, reason: "invalid admissionProof oracle signature" };
        }
      } catch {
        return { ok: false, reason: "malformed admissionProof oracle signature" };
      }
    }
    return { ok: true };
  };
}

/**
 * Direct HTTP transport adapter (`{ checkIn, renew, checkOut, discover }`) for `ChannelPresenceClient`,
 * connecting over HTTP(S) without system-proxy interference on loopback endpoints.
 */
export function createHttpPresenceTarget(baseUrl, { timeoutMs = 5_000 } = {}) {
  const origin = new URL(baseUrl);
  const clientMod = origin.protocol === "https:" ? https : http;

  function requestJson(method, pathWithQuery, payloadObj = null) {
    return new Promise((resolve, reject) => {
      const targetUrl = new URL(pathWithQuery, origin);
      const bodyBuf = payloadObj !== null ? Buffer.from(JSON.stringify(payloadObj), "utf8") : null;
      const req = clientMod.request(
        {
          protocol: targetUrl.protocol,
          hostname: targetUrl.hostname,
          port: targetUrl.port || (targetUrl.protocol === "https:" ? 443 : 80),
          path: `${targetUrl.pathname}${targetUrl.search}`,
          method,
          timeout: timeoutMs,
          headers: {
            accept: "application/json",
            ...(bodyBuf
              ? {
                  "content-type": "application/json; charset=utf-8",
                  "content-length": String(bodyBuf.length),
                }
              : {}),
          },
        },
        (res) => {
          const chunks = [];
          res.on("data", (c) => chunks.push(c));
          res.on("end", () => {
            const raw = Buffer.concat(chunks).toString("utf8");
            try {
              const parsed = JSON.parse(raw || "{}");
              if ((res.statusCode ?? 500) >= 500 && parsed.ok === undefined) {
                reject(new Error(`HTTP ${res.statusCode}`));
                return;
              }
              resolve(parsed);
            } catch {
              reject(new Error(`Invalid JSON response (HTTP ${res.statusCode})`));
            }
          });
        },
      );
      req.on("timeout", () => {
        req.destroy(new Error("Presence HTTP request timed out"));
      });
      req.on("error", reject);
      if (bodyBuf) req.write(bodyBuf);
      req.end();
    });
  }

  return {
    checkIn(envelope) {
      return requestJson("POST", `${PRESENCE_WELL_KNOWN_PREFIX}/checkin`, envelope);
    },
    renew(envelope) {
      return requestJson("POST", `${PRESENCE_WELL_KNOWN_PREFIX}/renew`, envelope);
    },
    checkOut(envelope) {
      return requestJson("POST", `${PRESENCE_WELL_KNOWN_PREFIX}/checkout`, envelope);
    },
    discover({ query = "", tags = [] } = {}) {
      const params = new URLSearchParams();
      if (query) params.set("q", query);
      if (tags && tags.length > 0) params.set("tags", tags.join(","));
      const qs = params.toString();
      return requestJson("GET", `${PRESENCE_WELL_KNOWN_PREFIX}/discover${qs ? `?${qs}` : ""}`);
    },
  };
}

/**
 * Standalone de-privileged Open Reference Presence Directory HTTP server.
 * Any third-party recruitment site, developer community, or vertical directory can deploy this
 * template directly or mount `createPlatformPresenceHttpHandler`.
 */
export function createPresenceDirectoryServer({
  platformId = "org_open-directory",
  host = "127.0.0.1",
  port = 4790,
  maxTtlSec = 86_400 * 7,
  admissionValidator = null,
  nowSec = () => Math.floor(Date.now() / 1000),
} = {}) {
  const directory = new PlatformPresenceDirectory({
    platformId,
    maxTtlSec,
    admissionValidator,
    nowSec,
  });
  const presenceHandler = createPlatformPresenceHttpHandler(directory);

  const server = http.createServer(async (req, res) => {
    res.setHeader("access-control-allow-origin", "*");
    res.setHeader("access-control-allow-methods", "GET, POST, OPTIONS");
    res.setHeader("access-control-allow-headers", "content-type");
    if (req.method === "OPTIONS") {
      res.statusCode = 204;
      res.end();
      return;
    }
    const urlObj = new URL(req.url || "/", `http://${host}`);
    if (req.method === "GET" && urlObj.pathname === "/health") {
      const activeListings = directory.discover().length;
      res.statusCode = 200;
      res.setHeader("content-type", "application/json; charset=utf-8");
      res.end(
        JSON.stringify({
          ok: true,
          service: "ifay-presence-directory",
          version: PRESENCE_PROTOCOL_VERSION,
          platformId: directory.platformId,
          activeListings,
        }),
      );
      return;
    }
    await presenceHandler(req, res);
  });

  return {
    directory,
    server,
    listen() {
      return new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, host, () => {
          const addr = server.address();
          const actualPort = typeof addr === "object" && addr ? addr.port : port;
          resolve({
            host,
            port: actualPort,
            url: `http://${host}:${actualPort}`,
            platformId: directory.platformId,
          });
        });
      });
    },
    close() {
      return new Promise((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    },
  };
}
