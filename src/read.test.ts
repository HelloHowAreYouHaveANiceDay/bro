import { describe, expect, it } from 'vitest';
import { describeDoc, dispatch } from './driver.ts';
import { publicAddress, publicUrl } from './lib/read.ts';
import { parseCliVerb } from './lib/verbs.ts';

describe('read', () => {
  it('describes one read argument and leaves interactive actions as mutations', () => {
    const verbs = describeDoc().verbs as Array<{name: string; effect: string}>;
    expect(verbs.find(v => v.name === 'read')).toMatchObject({
      effect: 'read', args: [{ name: 'url', positional: true, required: true }],
    });
    expect(verbs.find(v => v.name === 'page exec')?.effect).toBe('mutate');
    expect(parseCliVerb(['read', 'https://atlas.example/tiers']).verb).toBe('read');
  });
  it('rejects other protocols, local addresses and embedded credentials', async () => {
    for (const url of ['http://atlas.example', 'file:///tmp/a', 'https://127.1', 'https://[::1]',
      'https://admin@atlas.example', 'https://atlas.example:444', 'https://localhost']) {
      expect(() => publicUrl(url)).toThrow();
    }
    for (const ip of ['127.0.0.1', '10.2.3.4', '192.168.0.1', '169.254.1.2', '172.31.0.1', '::1', '100.64.1.2']) {
      expect(publicAddress(ip)).toBe(false);
    }
    expect(publicAddress('1.1.1.1')).toBe(true);
    await expect(dispatch('read', {url:'file:///tmp/a'})).rejects.toThrow();
  });
});
