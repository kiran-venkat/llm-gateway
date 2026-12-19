export interface StreamChunkUsage {
  promptTokens: number;
  completionTokens: number;
}

export interface StreamChunk {
  /** The delta text for this chunk */
  content: string;
  /** Chunk sequence number (0-based) */
  index: number;
  /** True on the final chunk */
  done: boolean;
  /**
   * Provider-reported token usage. Optional; when present it is set on the
   * final (done: true) chunk only. StreamService uses it for metering;
   * without it the usage is estimated.
   */
  usage?: StreamChunkUsage;
}
