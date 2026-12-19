export interface StreamChunkUsage {
  promptTokens: number;
  completionTokens: number;
}

/** Usage as an adapter reports it: either field may be missing. */
export type StreamChunkUsageUpdate = Partial<StreamChunkUsage>;

export interface StreamChunk {
  /** The delta text for this chunk. Empty on usage-only and done chunks. */
  content: string;
  /** Chunk sequence number (0-based) */
  index: number;
  /** True on the final chunk */
  done: boolean;
  /**
   * Provider-reported token usage. Rules (enforced by StreamService):
   * - Any chunk may carry it. Values are cumulative: a field on a later chunk
   *   overwrites the same field from an earlier chunk. A chunk may carry only
   *   one field (e.g. Anthropic reports promptTokens at message_start, before
   *   any text).
   * - A chunk with empty `content` that is not `done` is usage-only: it is
   *   never written to the client, never counted as a chunk, and does not
   *   trigger the SSE header flush.
   * - The stream's usage is `provider`-sourced only if the `done: true` chunk
   *   carries `usage`. Otherwise (midway error, client disconnect, no final
   *   usage) it is `estimated`: promptTokens = the last reported value if
   *   > 0, else the caller's estimate; completionTokens = max(last reported
   *   value, ceil(chars / 4) of the delivered content).
   */
  usage?: StreamChunkUsageUpdate;
}
