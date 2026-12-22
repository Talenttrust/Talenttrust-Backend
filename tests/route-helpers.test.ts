import { createHmac } from 'crypto';
import type { Request } from 'express';
import {
  ChainReadCache,
  chainIdParam,
  parseCursorParam,
  parseEtagList,
  parseFilters,
  parseLimit,
  parseSortParam,
  resolveCursorSecret,
  serializeCursor,
} from '../src/routes/helpers';
import { HttpError } from '../src/store';

describe('route helpers', () => {
  describe('serializeCursor and parseCursorParam', () => {
    const secret = 'test-cursor-secret';

    it('round-trips a valid cursor with the same sort and secret', () => {
      const cursor = { sort: '-createdAt', lastValue: '2026-01-01T00:00:00.000Z', lastId: 42 };
      const token = serializeCursor(cursor, secret);
      expect(token.split('.')).toHaveLength(2);
      expect(parseCursorParam(token, '-createdAt', secret)).toEqual(cursor);
    });

    it('returns undefined when cursor is undefined or empty string', () => {
      expect(parseCursorParam(undefined, '-createdAt', secret)).toBeUndefined();
      expect(parseCursorParam('', '-createdAt', secret)).toBeUndefined();
    });

    it('rejects a cursor that does not have exactly two dot-separated parts', () => {
      expect(() => parseCursorParam('singlepart', '-createdAt', secret)).toThrow(HttpError);
      expect(() => parseCursorParam('a.b.c', '-createdAt', secret)).toThrow(HttpError);
    });

    it('rejects a cursor with a tampered signature or wrong secret', () => {
      const token = serializeCursor({ sort: '-createdAt', lastValue: '100', lastId: 1 }, secret);
      const [payload, sig] = token.split('.');
      const tamperedSig = sig.slice(0, -1) + (sig.endsWith('a') ? 'b' : 'a');

      expect(() => parseCursorParam(`${payload}.${tamperedSig}`, '-createdAt', secret)).toThrow(
        expect.objectContaining({ status: 400, code: 'invalid_cursor' }),
      );
      expect(() => parseCursorParam(token, '-createdAt', 'other-secret')).toThrow(
        expect.objectContaining({ status: 400, code: 'invalid_cursor' }),
      );
    });

    it('rejects a validly signed cursor whose payload is not valid JSON', () => {
      const payload = Buffer.from('not-json').toString('base64url');
      const sig = createHmac('sha256', secret).update(payload).digest('base64url');

      expect(() => parseCursorParam(`${payload}.${sig}`, '-createdAt', secret)).toThrow(
        expect.objectContaining({ status: 400, code: 'invalid_cursor' }),
      );
    });

    it('rejects a cursor whose sort does not match the requested sort', () => {
      const token = serializeCursor({ sort: '-createdAt', lastValue: '100', lastId: 1 }, secret);

      expect(() => parseCursorParam(token, 'totalAmount', secret)).toThrow(
        expect.objectContaining({ status: 400, code: 'invalid_cursor' }),
      );
    });
  });

  describe('parseFilters', () => {
    const q = (query: Record<string, unknown>) => query as Request['query'];

    it('parses valid status lists, party/role, dates, linked, token, and trimmed q', () => {
      const filters = parseFilters(
        q({
          status: ' Funded , Completed ',
          party: 'GABC123',
          role: 'client',
          token: 'USDC',
          createdAfter: '2026-01-01T00:00:00Z',
          createdBefore: '2026-12-31T23:59:59Z',
          linked: 'true',
          q: '  milestone  ',
        }),
      );

      expect(filters).toEqual({
        status: ['Funded', 'Completed'],
        party: 'GABC123',
        role: 'client',
        token: 'USDC',
        createdAfter: '2026-01-01T00:00:00Z',
        createdBefore: '2026-12-31T23:59:59Z',
        linked: true,
        q: 'milestone',
      });
    });

    it('parses linked=false and role=freelancer', () => {
      const filters = parseFilters(q({ party: 'GXYZ', role: 'freelancer', linked: 'false' }));
      expect(filters).toEqual({ party: 'GXYZ', role: 'freelancer', linked: false });
    });

    it('rejects an invalid status in status list', () => {
      expect(() => parseFilters(q({ status: 'Funded,bogus' }))).toThrow(
        expect.objectContaining({ status: 400, code: 'invalid_query' }),
      );
    });

    it('rejects role without party', () => {
      expect(() => parseFilters(q({ role: 'client' }))).toThrow(
        expect.objectContaining({ status: 400, code: 'invalid_query', message: 'role requires party' }),
      );
    });

    it('rejects an invalid role value', () => {
      expect(() => parseFilters(q({ party: 'GABC', role: 'admin' }))).toThrow(
        expect.objectContaining({ status: 400, code: 'invalid_query' }),
      );
    });

    it('rejects q when empty after trimming or longer than 64 characters', () => {
      expect(() => parseFilters(q({ q: '   ' }))).toThrow(
        expect.objectContaining({ status: 400, code: 'invalid_query' }),
      );
      expect(() => parseFilters(q({ q: 'a'.repeat(65) }))).toThrow(
        expect.objectContaining({ status: 400, code: 'invalid_query' }),
      );
      expect(parseFilters(q({ q: 'a'.repeat(64) }))).toEqual({ q: 'a'.repeat(64) });
    });
  });

  describe('parseLimit', () => {
    it('defaults to 20 when undefined and accepts integers 1..100', () => {
      expect(parseLimit(undefined)).toBe(20);
      expect(parseLimit('1')).toBe(1);
      expect(parseLimit('50')).toBe(50);
      expect(parseLimit('100')).toBe(100);
    });

    it('rejects out-of-range, non-integer, and non-string limits', () => {
      for (const bad of ['0', '-5', '101', '1.5', 'abc', '', 20, ['10']]) {
        expect(() => parseLimit(bad)).toThrow(
          expect.objectContaining({ status: 400, code: 'invalid_query' }),
        );
      }
    });
  });

  describe('parseSortParam', () => {
    it('defaults to -createdAt and accepts valid ascending/descending sort fields', () => {
      expect(parseSortParam(undefined)).toBe('-createdAt');
      expect(parseSortParam('createdAt')).toBe('createdAt');
      expect(parseSortParam('-createdAt')).toBe('-createdAt');
      expect(parseSortParam('updatedAt')).toBe('updatedAt');
      expect(parseSortParam('-updatedAt')).toBe('-updatedAt');
      expect(parseSortParam('totalAmount')).toBe('totalAmount');
      expect(parseSortParam('-totalAmount')).toBe('-totalAmount');
    });

    it('rejects unsupported sort fields', () => {
      for (const bad of ['id', '-id', 'status', '', '--createdAt']) {
        expect(() => parseSortParam(bad)).toThrow(
          expect.objectContaining({ status: 400, code: 'invalid_query' }),
        );
      }
    });
  });

  describe('parseEtagList', () => {
    it('returns an empty list for undefined or empty headers', () => {
      expect(parseEtagList(undefined)).toEqual([]);
      expect(parseEtagList('')).toEqual([]);
      expect(parseEtagList(' , , ')).toEqual([]);
    });

    it('strips weak prefixes, trims whitespace, and preserves wildcard *', () => {
      expect(parseEtagList('W/"1-1"')).toEqual(['"1-1"']);
      expect(parseEtagList('*')).toEqual(['*']);
      expect(parseEtagList(' W/"1-1" , "2-3", W/"4-5" ')).toEqual(['"1-1"', '"2-3"', '"4-5"']);
    });
  });

  describe('resolveCursorSecret', () => {
    const originalEnv = { ...process.env };

    afterEach(() => {
      process.env = { ...originalEnv };
    });

    it('prefers CURSOR_SECRET over AUTH_SECRET and random', () => {
      process.env.CURSOR_SECRET = 'env-cursor-secret';
      process.env.AUTH_SECRET = 'env-auth-secret';

      expect(resolveCursorSecret()).toBe('env-cursor-secret');
      expect(resolveCursorSecret({ cursorSecret: 'opt-cursor-secret', authSecret: 'opt-auth-secret' })).toBe(
        'opt-cursor-secret',
      );
    });

    it('derives from AUTH_SECRET when CURSOR_SECRET is unset', () => {
      delete process.env.CURSOR_SECRET;
      process.env.AUTH_SECRET = 'env-auth-secret';

      const expectedFromEnv = createHmac('sha256', 'env-auth-secret').update('cursor').digest('base64url');
      expect(resolveCursorSecret()).toBe(expectedFromEnv);

      const expectedFromOpt = createHmac('sha256', 'opt-auth-secret').update('cursor').digest('base64url');
      expect(resolveCursorSecret({ authSecret: 'opt-auth-secret' })).toBe(expectedFromOpt);
    });

    it('falls back to an ephemeral random secret when both CURSOR_SECRET and AUTH_SECRET are unset', () => {
      delete process.env.CURSOR_SECRET;
      delete process.env.AUTH_SECRET;
      process.env.NODE_ENV = 'test';

      const first = resolveCursorSecret();
      const second = resolveCursorSecret();

      expect(typeof first).toBe('string');
      expect(first.length).toBeGreaterThanOrEqual(32);
      expect(first).not.toBe(second);
    });
  });

  describe('chainIdParam', () => {
    it('parses valid positive u64 values including boundaries', () => {
      expect(chainIdParam('1')).toBe(1n);
      expect(chainIdParam('18446744073709551615')).toBe(18_446_744_073_709_551_615n);
    });

    it('rejects zero, negative, leading-zero, non-numeric, and u64-overflow values', () => {
      for (const bad of ['0', '-1', '01', 'abc', '', '18446744073709551616']) {
        expect(() => chainIdParam(bad)).toThrow(
          expect.objectContaining({ status: 400, code: 'invalid_chain_id' }),
        );
      }
    });
  });

  describe('ChainReadCache', () => {
    beforeEach(() => {
      jest.useFakeTimers();
      jest.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
    });

    afterEach(() => {
      jest.useRealTimers();
    });

    it('caches values until TTL expires and reloads after expiry', async () => {
      const cache = new ChainReadCache(1_000, 10);
      const load = jest.fn<Promise<string>, []>()
        .mockResolvedValueOnce('first')
        .mockResolvedValueOnce('second');

      await expect(cache.get('k1', load)).resolves.toBe('first');
      jest.advanceTimersByTime(999);
      await expect(cache.get('k1', load)).resolves.toBe('first');
      expect(load).toHaveBeenCalledTimes(1);

      jest.advanceTimersByTime(1);
      await expect(cache.get('k1', load)).resolves.toBe('second');
      expect(load).toHaveBeenCalledTimes(2);
    });

    it('evicts the oldest entry when maxEntries is reached', async () => {
      const cache = new ChainReadCache(10_000, 2);
      const loadA = jest.fn<Promise<string>, []>()
        .mockResolvedValueOnce('a1')
        .mockResolvedValueOnce('a2');
      const loadB = jest.fn<Promise<string>, []>().mockResolvedValue('b1');
      const loadC = jest.fn<Promise<string>, []>().mockResolvedValue('c1');

      await expect(cache.get('a', loadA)).resolves.toBe('a1');
      await expect(cache.get('b', loadB)).resolves.toBe('b1');
      await expect(cache.get('c', loadC)).resolves.toBe('c1');

      // 'b' and 'c' remain cached; 'a' was evicted
      await expect(cache.get('b', loadB)).resolves.toBe('b1');
      await expect(cache.get('c', loadC)).resolves.toBe('c1');
      expect(loadB).toHaveBeenCalledTimes(1);
      expect(loadC).toHaveBeenCalledTimes(1);

      await expect(cache.get('a', loadA)).resolves.toBe('a2');
      expect(loadA).toHaveBeenCalledTimes(2);
    });

    it('does not cache rejected promises', async () => {
      const cache = new ChainReadCache(10_000, 10);
      const load = jest.fn<Promise<string>, []>()
        .mockRejectedValueOnce(new Error('rpc down'))
        .mockResolvedValueOnce('recovered');

      await expect(cache.get('k1', load)).rejects.toThrow('rpc down');
      await expect(cache.get('k1', load)).resolves.toBe('recovered');
      expect(load).toHaveBeenCalledTimes(2);
    });
  });
});
