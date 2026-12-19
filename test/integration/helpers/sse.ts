import { IncomingMessage } from 'http';
import { Response } from 'superagent';

/** One parsed `data:` event: a JSON object, or the literal '[DONE]'. */
export type SseEvent = Record<string, unknown> | '[DONE]';

/** Superagent parser that buffers an SSE body into a string. */
export function bufferText(
  res: Response,
  callback: (err: Error | null, body: string) => void,
): void {
  // On Node, superagent hands parsers the raw IncomingMessage stream.
  const stream = res as unknown as IncomingMessage;
  let body = '';
  stream.setEncoding('utf8');
  stream.on('data', (chunk: string) => {
    body += chunk;
  });
  stream.on('end', () => callback(null, body));
}

export function parseSse(body: string): SseEvent[] {
  return body
    .split('\n\n')
    .map((block) => block.trim())
    .filter((block) => block.startsWith('data: '))
    .map((block) => {
      const data = block.slice('data: '.length);
      return data === '[DONE]'
        ? '[DONE]'
        : (JSON.parse(data) as Record<string, unknown>);
    });
}

/** Text of each content delta, in order. */
export function deltaContents(events: SseEvent[]): string[] {
  const out: string[] = [];
  for (const e of events) {
    if (e === '[DONE]') continue;
    const choices = e['choices'] as
      | Array<{ delta?: { content?: string } }>
      | undefined;
    const content = choices?.[0]?.delta?.content;
    if (typeof content === 'string') out.push(content);
  }
  return out;
}
