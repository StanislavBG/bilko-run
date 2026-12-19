import { describe, it, expect } from 'vitest';
import type { FastifyRequest } from 'fastify';
import { clientIp } from '../server/client-ip.js';

describe('clientIp', () => {
  it('cf-connecting-ip wins over a spoofed x-forwarded-for', () => {
    expect(clientIp({ ip: '9.9.9.9', headers: { 'cf-connecting-ip': '1.2.3.4', 'x-forwarded-for': '6.6.6.6' } })).toBe('1.2.3.4');
  });
  it.each([
    ['empty', ''],
    ['array', ['1.1.1.1', '2.2.2.2']],
    ['unknown', 'unknown'],
    ['comma-joined', '1.1.1.1, 2.2.2.2'],
  ])('%s cf header falls back to req.ip', (_n, v) => {
    expect(clientIp({ ip: '9.9.9.9', headers: { 'cf-connecting-ip': v as any, 'x-forwarded-for': '6.6.6.6' } })).toBe('9.9.9.9');
  });
  it('returns empty string with no source', () => {
    expect(clientIp({ headers: {} })).toBe('');
  });
  it('accepts a FastifyRequest without a cast', () => {
    const req = { ip: '9.9.9.9', headers: { 'cf-connecting-ip': '1.2.3.4' } } as unknown as FastifyRequest;
    expect(clientIp(req)).toBe('1.2.3.4');
  });
});
