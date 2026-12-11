import type { WsClientMessage } from "./index.js";

export const MAX_SEGMENTS_PER_REPORT = 512;
export const MAX_SEGMENT_ID_LENGTH = 512;
export const MAX_WEB_SOCKET_PAYLOAD_BYTES = 64 * 1024;
export const INVENTORY_CHARACTERS_PER_SECOND = 16 * 1024;
export const INVENTORY_BURST_CHARACTERS = 256 * 1024;

type Report = Extract<WsClientMessage, { type: "report_segments" }>;
const encoder = new TextEncoder();

/** Sends one bounded frame per report tick, resuming from the last successful send. */
export class SegmentInventoryReporter {
  private readonly reported = new Set<string>();
  private replace = false;
  private availableCharacters = INVENTORY_BURST_CHARACTERS / 2;
  private updatedAt = performance.now();

  reset(replace: boolean): void {
    this.reported.clear();
    this.replace = replace;
  }

  report(
    broadcastId: string,
    peerId: string,
    current: ReadonlySet<string>,
    send: (report: Report) => boolean,
  ): void {
    const added: string[] = [];
    const removed: string[] = [];
    const report: Report = {
      type: "report_segments", broadcastId, peerId,
      ...(this.replace ? { segments: added, replace: true } : { added, removed }),
    };
    const now = performance.now();
    // Keep headroom for bursts in delivery and preserve the budget across reconnects.
    this.availableCharacters = Math.min(INVENTORY_BURST_CHARACTERS / 2,
      this.availableCharacters + (now - this.updatedAt) * INVENTORY_CHARACTERS_PER_SECOND / 1000);
    this.updatedAt = now;
    let bytes = encoder.encode(JSON.stringify(report)).length;
    let characters = 0;
    const append = (list: string[], id: string): boolean => {
      const size = encoder.encode(JSON.stringify(id)).length + Number(list.length > 0);
      if (list.length >= MAX_SEGMENTS_PER_REPORT || bytes + size > MAX_WEB_SOCKET_PAYLOAD_BYTES ||
          characters + id.length > this.availableCharacters) return false;
      list.push(id);
      bytes += size;
      characters += id.length;
      return true;
    };
    for (const id of this.reported) {
      if (!current.has(id) && !append(removed, id)) break;
    }
    for (const id of current) {
      if (!id.length || id.length > MAX_SEGMENT_ID_LENGTH || this.reported.has(id)) continue;
      if (!append(added, id)) break;
    }
    if (!this.replace && !added.length && !removed.length) return;
    if (!send(report)) return;
    this.replace = false;
    this.availableCharacters -= characters;
    for (const id of removed) this.reported.delete(id);
    for (const id of added) this.reported.add(id);
  }
}
