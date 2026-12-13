import { randomBytes } from "node:crypto";

export const LINK_STATUS = Object.freeze({
  ACTIVE: "ACTIVE",
  SEVERED: "SEVERED",
});

export const ledgerErrorCodes = Object.freeze({
  INVALID_PEER_ID: "INVALID_PEER_ID",
  INVALID_CHANNEL_ID: "INVALID_CHANNEL_ID",
  CHANNEL_ALREADY_SEVERED: "CHANNEL_ALREADY_SEVERED",
  LINK_NOT_FOUND: "LINK_NOT_FOUND",
  PROMOTE_SOURCE_INACTIVE: "PROMOTE_SOURCE_INACTIVE",
});

/**
 * Tracks external peer connections strictly scoped by the Channel Facet (`chn_...`) through
 * which each connection was acquired.
 *
 * Core invariants:
 * 1. Provenance preservation: every connection retains its acquiring `channelId` & `platformId`.
 * 2. Multi-channel OR semantics: a peer remains reachable iff AT LEAST ONE of its channel links is ACTIVE.
 * 3. Channel-level sever: burning a `chn_` severs all links on that channel in O(N) while preserving
 *    peers who also hold an active link on another channel (or were promoted beforehand).
 */
export class ChannelPeerLedger {
  constructor() {
    /** @type {Map<string, Map<string, Record<string, unknown>>>} peerId -> (channelId -> link) */
    this._peers = new Map();
    /** @type {Set<string>} */
    this._severedChannels = new Set();
  }

  /**
   * Records a new active connection with `peerId` acquired through `channelId` on `platformId`.
   */
  establishChannelLink({
    peerId,
    channelId,
    platformId,
    sessionMandateId = `mandate_${randomBytes(8).toString("hex")}`,
    metadata = {},
    establishedAtSec = Math.floor(Date.now() / 1000),
  }) {
    if (typeof peerId !== "string" || peerId.trim().length === 0) {
      return { ok: false, error: ledgerErrorCodes.INVALID_PEER_ID };
    }
    if (typeof channelId !== "string" || !/^chn_[a-z2-7]{16,64}$/i.test(channelId.trim())) {
      return { ok: false, error: ledgerErrorCodes.INVALID_CHANNEL_ID };
    }
    const normPeer = peerId.trim();
    const normChannel = channelId.trim().toLowerCase();
    const normPlatform = String(platformId ?? "unknown").trim().toLowerCase();

    if (this._severedChannels.has(normChannel)) {
      return { ok: false, error: ledgerErrorCodes.CHANNEL_ALREADY_SEVERED };
    }

    let links = this._peers.get(normPeer);
    if (!links) {
      links = new Map();
      this._peers.set(normPeer, links);
    }

    const link = {
      peerId: normPeer,
      channelId: normChannel,
      platformId: normPlatform,
      sessionMandateId,
      metadata: { ...metadata },
      establishedAtSec,
      status: LINK_STATUS.ACTIVE,
      severedAtSec: null,
      severReason: null,
    };
    links.set(normChannel, link);
    return { ok: true, value: { ...link } };
  }

  /**
   * Multi-channel OR reachability check:
   * Returns true iff `peerId` has AT LEAST ONE active, non-severed channel link.
   */
  isPeerReachable(peerId) {
    return this.getActiveLinksForPeer(peerId).length > 0;
  }

  /**
   * Authorizes an incoming message/handshake from `peerId` arriving on `channelId`.
   * Rejects if that specific channel link is missing or severed.
   */
  canAcceptOnChannel(peerId, channelId) {
    if (typeof peerId !== "string" || typeof channelId !== "string") return false;
    const normChannel = channelId.trim().toLowerCase();
    if (this._severedChannels.has(normChannel)) return false;
    const links = this._peers.get(peerId.trim());
    if (!links) return false;
    const link = links.get(normChannel);
    return Boolean(link && link.status === LINK_STATUS.ACTIVE);
  }

  getActiveLinksForPeer(peerId) {
    if (typeof peerId !== "string") return [];
    const links = this._peers.get(peerId.trim());
    if (!links) return [];
    return Array.from(links.values())
      .filter((l) => l.status === LINK_STATUS.ACTIVE && !this._severedChannels.has(l.channelId))
      .map((l) => ({ ...l }));
  }

  getAllLinksForPeer(peerId) {
    if (typeof peerId !== "string") return [];
    const links = this._peers.get(peerId.trim());
    if (!links) return [];
    return Array.from(links.values()).map((l) => ({ ...l }));
  }

  /**
   * Promotes an existing peer from a temporary platform channel (e.g. job board) to a
   * persistent/direct channel before severing the original platform channel.
   */
  promotePeerToChannel({
    peerId,
    fromChannelId,
    targetChannelId,
    targetPlatformId = "direct:trusted",
    newSessionMandateId = `mandate_${randomBytes(8).toString("hex")}`,
    metadata = {},
    nowSec = Math.floor(Date.now() / 1000),
  }) {
    if (typeof peerId !== "string" || !this.canAcceptOnChannel(peerId, fromChannelId)) {
      return { ok: false, error: ledgerErrorCodes.PROMOTE_SOURCE_INACTIVE };
    }
    return this.establishChannelLink({
      peerId,
      channelId: targetChannelId,
      platformId: targetPlatformId,
      sessionMandateId: newSessionMandateId,
      metadata: {
        ...metadata,
        promotedFromChannelId: fromChannelId.trim().toLowerCase(),
        promotedAtSec: nowSec,
      },
      establishedAtSec: nowSec,
    });
  }

  /**
   * Severs EVERY connection acquired via `channelId`.
   * Returns:
   * - `fullyDisconnectedPeers`: peers whose active channel set dropped to 0 (completely cut off).
   * - `retainedPeersViaOtherChannels`: peers who lost this channel link but still have >=1 active link elsewhere.
   */
  severChannel(channelId, options = {}) {
    if (typeof channelId !== "string" || !/^chn_[a-z2-7]{16,64}$/i.test(channelId.trim())) {
      return { ok: false, error: ledgerErrorCodes.INVALID_CHANNEL_ID };
    }
    const normChannel = channelId.trim().toLowerCase();
    const nowSec = options.nowSec ?? Math.floor(Date.now() / 1000);
    const reason = options.reason ?? "channel-checkout-sever";

    this._severedChannels.add(normChannel);

    const severedLinks = [];
    const fullyDisconnectedPeers = [];
    const retainedPeersViaOtherChannels = [];

    for (const [peerId, links] of this._peers.entries()) {
      const link = links.get(normChannel);
      if (!link || link.status !== LINK_STATUS.ACTIVE) continue;

      link.status = LINK_STATUS.SEVERED;
      link.severedAtSec = nowSec;
      link.severReason = reason;
      severedLinks.push({ peerId, channelId: normChannel, sessionMandateId: link.sessionMandateId });

      if (this.isPeerReachable(peerId)) {
        retainedPeersViaOtherChannels.push(peerId);
      } else {
        fullyDisconnectedPeers.push(peerId);
      }
    }

    return {
      ok: true,
      value: {
        channelId: normChannel,
        severedAtSec: nowSec,
        reason,
        severedLinkCount: severedLinks.length,
        fullyDisconnectedPeers,
        retainedPeersViaOtherChannels,
      },
    };
  }

  listReachablePeers() {
    const out = [];
    for (const peerId of this._peers.keys()) {
      const active = this.getActiveLinksForPeer(peerId);
      if (active.length > 0) {
        out.push({ peerId, activeChannelCount: active.length, channels: active });
      }
    }
    return out;
  }
}
