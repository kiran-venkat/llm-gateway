import { RequestIdMiddleware } from './request-id.middleware';
import { Request, Response } from 'express';

function makeReq(xRequestId?: string): Partial<Request> {
  return {
    headers: xRequestId ? { 'x-request-id': xRequestId } : {},
    requestId: undefined as unknown as string,
  };
}

function makeRes(): jest.Mocked<Pick<Response, 'setHeader'>> {
  return { setHeader: jest.fn() };
}

describe('RequestIdMiddleware', () => {
  let middleware: RequestIdMiddleware;
  const next = jest.fn();

  beforeEach(() => {
    middleware = new RequestIdMiddleware();
    next.mockClear();
  });

  it('generates a UUID and attaches it to req.requestId', () => {
    const req = makeReq();
    middleware.use(req as Request, makeRes() as unknown as Response, next);

    expect(req.requestId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
  });

  it('sets X-Request-Id response header', () => {
    const req = makeReq();
    const res = makeRes();
    middleware.use(req as Request, res as unknown as Response, next);

    expect(res.setHeader).toHaveBeenCalledWith('X-Request-Id', req.requestId);
  });

  it('honours an inbound X-Request-Id header from the caller', () => {
    const inboundId = 'client-trace-abc-123';
    const req = makeReq(inboundId);
    const res = makeRes();
    middleware.use(req as Request, res as unknown as Response, next);

    expect(req.requestId).toBe(inboundId);
    expect(res.setHeader).toHaveBeenCalledWith('X-Request-Id', inboundId);
  });

  it('ignores an empty inbound X-Request-Id and generates a fresh UUID', () => {
    const req = makeReq('');
    middleware.use(req as Request, makeRes() as unknown as Response, next);

    expect(req.requestId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
  });

  it('calls next()', () => {
    middleware.use(
      makeReq() as Request,
      makeRes() as unknown as Response,
      next,
    );
    expect(next).toHaveBeenCalledTimes(1);
  });

  it('generates a unique ID per request', () => {
    const req1 = makeReq();
    const req2 = makeReq();
    middleware.use(req1 as Request, makeRes() as unknown as Response, next);
    middleware.use(req2 as Request, makeRes() as unknown as Response, next);

    expect(req1.requestId).not.toBe(req2.requestId);
  });

  // ── Billing slice 3: server-generated usage event id ──────────────────────
  const UUID =
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

  it('always generates a server usageEventId and sets X-Usage-Event-Id', () => {
    const req = makeReq('not-a-uuid');
    const res = makeRes();
    middleware.use(req as Request, res as unknown as Response, next);

    expect(req.usageEventId).toMatch(UUID);
    expect(req.usageEventId).not.toBe('not-a-uuid');
    expect(res.setHeader).toHaveBeenCalledWith(
      'X-Usage-Event-Id',
      req.usageEventId,
    );
  });

  it('a reused client X-Request-Id still gets a fresh usageEventId each time', () => {
    const a = makeReq('same-id');
    const b = makeReq('same-id');
    middleware.use(a as Request, makeRes() as unknown as Response, next);
    middleware.use(b as Request, makeRes() as unknown as Response, next);

    expect(a.requestId).toBe(b.requestId);
    expect(a.usageEventId).not.toBe(b.usageEventId);
  });

  it('clientRequestId is the inbound header (cut to 128 chars), undefined when absent', () => {
    const none = makeReq();
    middleware.use(none as Request, makeRes() as unknown as Response, next);
    expect(none.clientRequestId).toBeUndefined();

    const long = 'x'.repeat(300);
    const req = makeReq(long);
    const res = makeRes();
    middleware.use(req as Request, res as unknown as Response, next);
    expect(req.clientRequestId).toBe('x'.repeat(128));
    // The echoed X-Request-Id is unchanged.
    expect(res.setHeader).toHaveBeenCalledWith('X-Request-Id', long);
  });
});
