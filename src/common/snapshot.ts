import { Readable } from 'node:stream';
import { createInterface } from 'node:readline';
import { createGunzip } from 'node:zlib';
import { getObject } from './s3';

// Large payloads (a whole allocation, a whole merit list) travel as gzipped
// JSON-lines files in object storage; the event carries only the key and a
// checksum. This reads one back, line by line.
export async function* readSnapshot<T = any>(key: string): AsyncGenerator<T> {
  const gz = await getObject(key);
  const rl = createInterface({ input: Readable.from(gz).pipe(createGunzip()), crlfDelay: Infinity });
  for await (const line of rl) {
    if (line) yield JSON.parse(line) as T;
  }
}

export async function* inBatches<T>(source: AsyncIterable<T>, size: number): AsyncGenerator<T[]> {
  let batch: T[] = [];
  for await (const item of source) {
    batch.push(item);
    if (batch.length >= size) {
      yield batch;
      batch = [];
    }
  }
  if (batch.length) yield batch;
}
