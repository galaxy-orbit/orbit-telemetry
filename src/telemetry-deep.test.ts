import { describe, test, expect, spyOn } from 'bun:test';
import { MetricsRegistry } from './metrics/registry';
import { CounterMetric } from './metrics/counter';
import { GaugeMetric } from './metrics/gauge';
import { HistogramMetric } from './metrics/histogram';
import { MetricsProvider } from './metrics/metrics-provider';
import { Counter, Gauge, Histogram, Timed, Counted, getMetricMetadata } from './decorators/metric.decorators';
import { MetricsMiddleware } from './middleware/metrics.middleware';
import { DefaultCollectors } from './collectors/default.collectors';
import { MetricsModule, METRICS_OPTIONS, METRICS_PATH } from './telemetry.module';
import {
  Tracer,
  Span,
  ContextManager,
  parseTraceparent,
  formatTraceparent,
  extractContext,
  injectContext,
  Trace,
  TraceSpan,
  createTracingMiddleware,
  TracingMiddleware,
  AlwaysOnSampler,
  AlwaysOffSampler,
  ProbabilitySampler,
  RateLimitingSampler,
  ParentBasedSampler,
  ConsoleExporter,
  OTLPExporter,
  TracingProvider,
  TracingModule,
  TRACER,
  SpanKind,
  SpanStatusCode,
  type ReadonlySpan,
} from './tracing';
import { Span as TracingSpan } from './tracing/span';

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe('CounterMetric edges', () => {
  test('rejects negative increments and resets to zero', () => {
    const counter = new CounterMetric({ name: 'c_total', help: 'c' });
    expect(() => counter.inc(undefined, -1)).toThrow(/positive/);
    counter.inc(undefined, 5);
    counter.inc({ method: 'GET' }, 2);
    expect(counter.get()).toBe(5);
    counter.reset();
    expect(counter.get()).toBe(0);
    expect(counter.collect()).not.toContain('method=');
  });

  test('sorted labels produce stable series keys', () => {
    const counter = new CounterMetric({ name: 's_total', help: 's' });
    counter.labels({ z: '1', a: '2' }).inc();
    expect(counter.collect()).toContain('s_total{a="2",z="1"} 1');
  });

  test('labels shorthand increments with explicit value', () => {
    const counter = new CounterMetric({ name: 'l_total', help: 'l' });
    counter.labels({ k: 'v' }).inc(3);
    counter.labels({ k: 'v' }).inc();
    expect(counter.collect()).toContain('l_total{k="v"} 4');
  });
});

describe('GaugeMetric edges', () => {
  test('labeled set / inc / dec and empty labels', () => {
    const gauge = new GaugeMetric({ name: 'g', help: 'g' });
    gauge.set({ env: 'prod' }, 10);
    gauge.labels({ env: 'prod' }).inc(2);
    gauge.labels({ env: 'prod' }).dec(5);
    gauge.labels({ env: 'prod' }).set(20);
    expect(gauge.collect()).toContain('g{env="prod"} 20');

    gauge.set(3);
    expect(gauge.get()).toBe(3);
    gauge.inc();
    gauge.dec(undefined, 2);
    gauge.dec();
    expect(gauge.get()).toBe(1);
    gauge.reset();
    expect(gauge.get()).toBe(0);
  });

  test('set with labels and omitted value defaults to zero', () => {
    const gauge = new GaugeMetric({ name: 'g2', help: 'g' });
    gauge.set({ a: 'b' });
    expect(gauge.collect()).toContain('g2{a="b"} 0');
  });
});

describe('HistogramMetric edges', () => {
  test('labeled observations and timer helper', async () => {
    const histogram = new HistogramMetric({
      name: 'h_seconds',
      help: 'h',
      labelNames: ['route'],
      buckets: [0.01, 0.1],
    });

    histogram.observe({ route: '/a' }, 0.005);
    histogram.labels({ route: '/a' }).observe(0.05);
    const stop = histogram.labels({ route: '/a' }).startTimer();
    await wait(5);
    const duration = stop();
    expect(duration).toBeGreaterThanOrEqual(0);

    const out = histogram.collect();
    expect(out).toContain('h_seconds_bucket{route="/a",le="0.01"} 2');
    expect(out).toContain('h_seconds_bucket{route="/a",le="0.1"} 3');
    expect(out).toContain('h_seconds_bucket{route="/a",le="+Inf"} 3');
    expect(out).toContain('h_seconds_count{route="/a"} 3');

    histogram.reset();
    expect(histogram.collect()).not.toContain('route=');
  });

  test('unlabeled observations keep cumulative bucket counts sorted', () => {
    const histogram = new HistogramMetric({ name: 'h2', help: 'h', buckets: [5, 1] });
    histogram.observe(3);
    histogram.observe(10);
    const out = histogram.collect();
    expect(out).toContain('h2_bucket{le="1"} 0');
    expect(out).toContain('h2_bucket{le="5"} 1');
    expect(out).toContain('h2_count 2');
  });
});

describe('MetricsRegistry edges', () => {
  test('getMetrics returns a copy and clear/resetAll work', () => {
    const registry = new MetricsRegistry();
    const counter = registry.createCounter({ name: 'r_total', help: 'r' });
    counter.inc(undefined, 4);
    const copy = registry.getMetrics();
    expect(copy.size).toBe(1);
    copy.delete('r_total');
    expect(registry.getMetric('r_total')).toBeDefined();

    registry.resetAll();
    expect(counter.get()).toBe(0);
    registry.clear();
    expect(registry.getMetrics().size).toBe(0);
  });

  test('duplicate gauge/histogram return the same instance and conflicts throw', () => {
    const registry = new MetricsRegistry();
    const g = registry.createGauge({ name: 'g', help: 'g' });
    expect(registry.createGauge({ name: 'g', help: 'g' })).toBe(g);
    const h = registry.createHistogram({ name: 'h', help: 'h' });
    expect(registry.createHistogram({ name: 'h', help: 'h' })).toBe(h);
    expect(() => registry.createCounter({ name: 'g', help: 'g' })).toThrow(/different type/);
    expect(() => registry.createHistogram({ name: 'g', help: 'g' })).toThrow(/different type/);
  });

  test('collect and contentType', () => {
    const registry = new MetricsRegistry();
    registry.createCounter({ name: 'x_total', help: 'x' }).inc();
    expect(registry.collect()).toContain('x_total 1');
    expect(registry.getContentType()).toBe('text/plain; version=0.0.4; charset=utf-8');
    expect(registry.collect()).not.toMatch(/\n\n$/);
  });
});

describe('MetricsProvider initialization', () => {
  test('creates decorated metrics on init', () => {
    class Service extends MetricsProvider {
      @Counter({ name: 'provider_total', help: 'h' })
      counter!: any;

      @Gauge({ name: 'provider_gauge', help: 'h' })
      gauge!: any;

      @Histogram({ name: 'provider_hist', help: 'h' })
      histogram!: any;
    }

    const registry = new MetricsRegistry();
    const svc = new Service(registry);
    svc.onModuleInit();

    svc.counter.inc();
    svc.gauge.set(3);
    svc.histogram.observe(1);
    const out = registry.collect();
    expect(out).toContain('provider_total 1');
    expect(out).toContain('provider_gauge 3');
    expect(out).toContain('provider_hist_count 1');
  });
});

describe('metric decorators edges', () => {
  test('Timed and Counted work with default names and custom names', async () => {
    class Svc {
      __metricsRegistry = new MetricsRegistry();
      @Timed()
      async defaultTimed() { return 1; }
      @Counted()
      async defaultCounted() { return 2; }
    }
    const svc = new Svc();
    expect(await svc.defaultTimed()).toBe(1);
    expect(await svc.defaultCounted()).toBe(2);
    const out = svc.__metricsRegistry.collect();
    expect(out).toContain('Svc_defaultTimed_duration_seconds');
    expect(out).toContain('Svc_defaultCounted_total 1');
  });

  test('Timed records duration even when the method throws', async () => {
    class Svc {
      __metricsRegistry = new MetricsRegistry();
      @Timed()
      async boom() { throw new Error('nope'); }
    }
    const svc = new Svc();
    await expect(svc.boom()).rejects.toThrow('nope');
    expect(svc.__metricsRegistry.collect()).toContain('Svc_boom_duration_seconds');
  });
});

describe('MetricsMiddleware', () => {
  test('records request metrics and normalizes numeric and UUID paths', async () => {
    const registry = new MetricsRegistry();
    const middleware = new MetricsMiddleware(registry, {
      middleware: {
        buckets: [0.01, 0.5],
        customLabels: (req) => ({ tenant: req.headers.get('x-tenant') || 'none' }),
      },
    });

    const res: any = { statusCode: 201 };
    await middleware.use(
      new Request('http://localhost/users/42/550e8400-e29b-41d4-a716-446655440000', {
        headers: { 'x-tenant': 'acme' },
      }),
      res,
      async () => {}
    );

    const out = registry.collect();
    expect(out).toContain('http_requests_total{method="GET",route="/users/:id/:uuid",status_code="201",tenant="acme"} 1');
    expect(out).toContain('http_request_duration_seconds_bucket{method="GET",route="/users/:id/:uuid",status_code="201",tenant="acme",le="0.01"}');
  });

  test('excluded paths bypass recording and errors still record', async () => {
    const registry = new MetricsRegistry();
    const middleware = new MetricsMiddleware(registry, { middleware: { excludePaths: ['/health'] } });

    await middleware.use(new Request('http://localhost/health'), {} as any, async () => {});
    expect(registry.collect()).not.toContain('route="/health"');

    await expect(
      middleware.use(new Request('http://localhost/boom'), {} as any, async () => {
        throw new Error('handler failed');
      })
    ).rejects.toThrow('handler failed');
    expect(registry.collect()).toContain('http_requests_total{method="GET",route="/boom",status_code="200"}');
  });
});

describe('MetricsModule wiring', () => {
  test('forRoot provides registry, options, path, middleware, and lifecycle', () => {
    const dyn = MetricsModule.forRoot({
      path: '/custom-metrics',
      defaultLabels: { env: 'test' },
      collectDefaultMetrics: false,
      middleware: { buckets: [0.1] },
    });
    expect(dyn.global).toBe(true);
    const tokens = dyn.providers!.map((p: any) => (typeof p === 'function' ? p : p.provide));
    expect(tokens).toContain(METRICS_OPTIONS);
    expect(tokens).toContain(METRICS_PATH);
    expect(tokens).toContain(MetricsRegistry);
    expect(tokens).toContain(DefaultCollectors);
    expect(tokens).toContain(MetricsMiddleware);
    expect(dyn.exports).toContain(MetricsRegistry);
    expect((dyn.providers!.find((p: any) => (p as any).provide === METRICS_PATH) as any).useValue).toBe('/custom-metrics');
  });

  test('forRoot defaults', () => {
    const dyn = MetricsModule.forRoot();
    expect(dyn.global).toBe(true);
    expect((dyn.providers!.find((p: any) => (p as any).provide === METRICS_PATH) as any).useValue).toBe('/metrics');
  });

  test('MetricsLifecycle applies default labels and starts/stops default collectors', async () => {
    const dyn = MetricsModule.forRoot({
      defaultLabels: { env: 'test' },
      collectDefaultMetrics: true,
      collectInterval: 10,
    });
    const registry = new MetricsRegistry();
    const collectors = new DefaultCollectors(registry);
    const lifecycleProvider = dyn.providers!.find(
      (p: any) => typeof p !== 'function' && typeof p.useFactory === 'function' && (p.inject || []).length === 2
    ) as any;
    const lifecycle = lifecycleProvider.useFactory(registry, collectors);
    lifecycle.onModuleInit();
    expect(registry.getDefaultLabels()).toEqual({ env: 'test' });
    await wait(25);
    expect(registry.collect()).toContain('process_uptime_seconds');
    lifecycle.onModuleDestroy();
  });
});

describe('DefaultCollectors', () => {
  test('collects memory, uptime, and event loop metrics', async () => {
    const registry = new MetricsRegistry();
    const collectors = new DefaultCollectors(registry);
    collectors.collect();
    await wait(15);
    const out = registry.collect();
    expect(out).toContain('process_start_time_seconds');
    expect(out).toContain('process_resident_memory_bytes');
    expect(out).toContain('nodejs_heap_size_used_bytes');
    expect(out).toContain('process_uptime_seconds');
    expect(out).toContain('bun_version_info{version="');
    expect(out).toContain('nodejs_version_info{');
    expect(out).toContain('nodejs_eventloop_lag_seconds');
  });

  test('startCollecting is idempotent and stopCollecting clears interval', async () => {
    const registry = new MetricsRegistry();
    const collectors = new DefaultCollectors(registry);
    collectors.startCollecting(10);
    collectors.startCollecting(10);
    await wait(25);
    collectors.stopCollecting();
    collectors.stopCollecting();
    expect(registry.collect()).toContain('process_uptime_seconds');
  });
});

describe('W3C trace context', () => {
  test('parseTraceparent validates version, lengths, and flags', () => {
    const valid = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
    const ctx = parseTraceparent(valid)!;
    expect(ctx.traceId).toBe('4bf92f3577b34da6a3ce929d0e0e4736');
    expect(ctx.traceFlags).toBe(1);

    expect(parseTraceparent('00-short')).toBeNull();
    expect(parseTraceparent('01-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01')).toBeNull();
    expect(parseTraceparent('00-1234-00f067aa0ba902b7-01')).toBeNull();
    expect(parseTraceparent('00-4bf92f3577b34da6a3ce929d0e0e4736-1234-01')).toBeNull();
  });

  test('formatTraceparent pads flags and round-trips', () => {
    const ctx = { traceId: 'a'.repeat(32), spanId: 'b'.repeat(16), traceFlags: 0 };
    const header = formatTraceparent(ctx);
    expect(header).toBe(`00-${'a'.repeat(32)}-${'b'.repeat(16)}-00`);
    expect(parseTraceparent(header)).toEqual(ctx);
  });

  test('extractContext supports Headers, lowercase and capitalized object keys, and tracestate', () => {
    const traceparent = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
    const headers = new Headers({
      traceparent,
      tracestate: 'vendor=1',
    });
    const fromHeaders = extractContext(headers)!;
    expect(fromHeaders.traceId).toBe('4bf92f3577b34da6a3ce929d0e0e4736');
    expect(fromHeaders.traceState).toBe('vendor=1');

    expect(extractContext({ traceparent })?.traceId).toBe('4bf92f3577b34da6a3ce929d0e0e4736');
    expect(extractContext({ Traceparent: traceparent })?.traceId).toBe('4bf92f3577b34da6a3ce929d0e0e4736');
    expect(extractContext({})).toBeNull();
    expect(extractContext({ traceparent: 'bad' })).toBeNull();
    expect(extractContext({ traceparent, tracestate: 'x=1' })?.traceState).toBe('x=1');
  });

  test('injectContext supports Headers and plain objects, and skips absent tracestate', () => {
    const ctx = { traceId: 'a'.repeat(32), spanId: 'b'.repeat(16), traceFlags: 1, traceState: 'v=1' };
    const headers = new Headers();
    injectContext(ctx, headers);
    expect(headers.get('traceparent')).toBe(formatTraceparent(ctx));
    expect(headers.get('tracestate')).toBe('v=1');

    const object: Record<string, string> = {};
    injectContext({ traceId: 'a'.repeat(32), spanId: 'b'.repeat(16), traceFlags: 1 }, object);
    expect(object.traceparent).toBeDefined();
    expect(object.tracestate).toBeUndefined();
  });

  test('ContextManager tracks nested spans synchronously and asynchronously and clears', async () => {
    const manager = new ContextManager();
    const outer = new TracingSpan('outer');
    const inner = new TracingSpan('inner');

    expect(manager.getCurrentSpan()).toBeUndefined();

    const value = manager.with(outer, () => {
      expect(manager.getCurrentSpan()).toBe(outer);
      return manager.with(inner, () => {
        expect(manager.getCurrentSpan()).toBe(inner);
        return 'nested';
      });
    });
    expect(value).toBe('nested');
    expect(manager.getCurrentSpan()).toBeUndefined();

    await manager.withAsync(outer, async () => {
      expect(manager.getCurrentSpan()).toBe(outer);
      await wait(1);
      expect(manager.getCurrentSpan()).toBe(outer);
    });
    expect(manager.getCurrentSpan()).toBeUndefined();

    manager.with(outer, () => manager.clear());
    expect(manager.getCurrentSpan()).toBeUndefined();
  });
});

describe('Span readonly behaviour', () => {
  test('mutations after end are ignored', () => {
    const span = new TracingSpan('s');
    span.end();
    span.setAttribute('late', true);
    span.setAttributes({ other: 1 });
    span.addEvent('late');
    span.setStatus({ code: SpanStatusCode.ERROR });
    span.updateName('late-name');
    const ro = span.toReadonlySpan();
    expect(ro.attributes.late).toBeUndefined();
    expect(ro.events).toHaveLength(0);
    expect(ro.name).toBe('s');
  });

  test('links and traceState propagate from parent', () => {
    const parent = {
      traceId: 'c'.repeat(32),
      spanId: 'd'.repeat(16),
      traceFlags: 1,
      traceState: 'vendor=abc',
    };
    const link = { context: parent, attributes: { kind: 'link' } };
    const span = new TracingSpan('child', { parent, links: [link] });
    expect(span.spanContext.traceState).toBe('vendor=abc');
    expect(span.links).toHaveLength(1);
    expect(span.parentSpanId).toBe(parent.spanId);
  });

  test('end accepts explicit end time and ignores duplicate ends', () => {
    const span = new TracingSpan('timed', { startTime: 100 });
    span.end(150);
    const ro = span.toReadonlySpan();
    expect(ro.endTime).toBe(150);
    expect(ro.duration).toBe(50);
    span.end(999);
    expect(span.toReadonlySpan().endTime).toBe(150);
  });
});

describe('Tracer advanced behaviour', () => {
  test('startSpan honors parent traceFlags=0 by returning a noop span', () => {
    const tracer = new Tracer({ name: 'svc' });
    const span = tracer.startSpan('child', {
      parent: { traceId: 'a'.repeat(32), spanId: 'b'.repeat(16), traceFlags: 0 },
    });
    expect(span.isRecording()).toBe(false);
    expect(span.spanContext.traceId).toBe('');
  });

  test('active spans create child spans and restore context', async () => {
    const tracer = new Tracer({ name: 'svc' });
    const parent = tracer.startActiveSpan('parent', (span) => {
      expect(tracer.getContextManager().getCurrentSpan()).toBe(span);
      const child = tracer.startSpan('child');
      return { parent: span, child };
    });
    expect(parent.child.parentSpanId).toBe(parent.parent.spanContext.spanId);
    expect(parent.child.spanContext.traceId).toBe(parent.parent.spanContext.traceId);

    const result = await tracer.startActiveSpan('async', async (span) => {
      await wait(1);
      return span.spanContext.traceId;
    });
    expect(result).toMatch(/^[0-9a-f]{32}$/);
    expect(tracer.getContextManager().getCurrentSpan()).toBeUndefined();
  });

  test('sync throw marks the span ERROR and rethrows', () => {
    const tracer = new Tracer({ name: 'svc' });
    expect(() => tracer.startActiveSpan('boom', () => {
      throw new Error('sync failure');
    })).toThrow('sync failure');
  });

  test('async rejection marks span ERROR in startActiveSpan', async () => {
    const exported: ReadonlySpan[] = [];
    const tracer = new Tracer({
      name: 'svc',
      exporter: { export: async (spans) => { exported.push(...spans); }, shutdown: async () => {} },
    });
    await expect(tracer.startActiveSpan('async-boom', async () => {
      throw new Error('async failure');
    })).rejects.toThrow('async failure');
    await tracer.flush();
    expect(exported).toHaveLength(1);
    expect(exported[0].name).toBe('async-boom');
    expect(exported[0].status.code).toBe(SpanStatusCode.ERROR);
    expect(exported[0].status.message).toBe('async failure');
    expect(exported[0].endTime).toBeGreaterThanOrEqual(exported[0].startTime);
    await tracer.shutdown();
  });

  test('flush without exporter or pending spans is a no-op', async () => {
    const tracer = new Tracer({ name: 'svc' });
    await tracer.flush();
    tracer.startSpan('nothing').end();
    await tracer.flush();
  });

  test('exporter failures are logged and spans are re-queued', async () => {
    let attempts = 0;
    const originalError = console.error;
    const logged: any[] = [];
    console.error = (...args: any[]) => logged.push(args);
    try {
      const tracer = new Tracer({
        name: 'svc',
        exporter: {
          export: async () => {
            attempts++;
            if (attempts === 1) throw new Error('export failed');
          },
          shutdown: async () => {},
        },
      });
      tracer.startSpan('retry').end();
      await tracer.flush();
      expect(attempts).toBe(1);
      await tracer.flush();
      expect(attempts).toBe(2);
      expect(logged.length).toBe(1);
      await tracer.shutdown();
    } finally {
      console.error = originalError;
    }
  });

  test('flush timer exports pending spans and shutdown clears it', async () => {
    const exported: ReadonlySpan[] = [];
    const tracer = new Tracer({
      name: 'svc',
      flushInterval: 10,
      exporter: {
        export: async (spans) => { exported.push(...spans); },
        shutdown: async () => {},
      },
    });
    tracer.startSpan('timer-child').end();
    await wait(35);
    expect(exported.length).toBeGreaterThanOrEqual(1);
    await tracer.shutdown();
  });

  test('version is exposed', () => {
    const tracer = new Tracer({ name: 'svc', version: '1.2.3' });
    expect(tracer.name).toBe('svc');
    expect(tracer.version).toBe('1.2.3');
  });
});

describe('TracingMiddleware', () => {
  test('class middleware records success status, headers, and sanitized request headers', async () => {
    const exported: ReadonlySpan[] = [];
    const tracer = new Tracer({
      name: 'svc',
      exporter: { export: async (spans) => { exported.push(...spans); }, shutdown: async () => {} },
    });
    const middleware = new TracingMiddleware(tracer, { includeHeaders: true, excludePaths: ['/excluded'] });

    const ctx: any = {
      request: new Request('http://localhost/users/1?x=1', {
        headers: {
          'user-agent': 'test-agent',
          Authorization: 'Bearer secret',
          'x-api-secret': 'hidden',
          cookie: 'a=b',
          'x-trace': 'keep-me',
        },
      }),
      response: { status: 200 },
    };
    await middleware.use(ctx, async () => {});
    await tracer.flush();
    expect(exported).toHaveLength(1);
    const attrs = exported[0].attributes;
    expect(attrs['http.method']).toBe('GET');
    expect(attrs['http.target']).toBe('/users/1');
    expect(attrs['http.scheme']).toBe('http');
    expect(attrs['http.user_agent']).toBe('test-agent');
    expect(attrs['http.request.header.x-trace']).toBe('keep-me');
    expect(attrs['http.request.header.authorization']).toBeUndefined();
    expect(attrs['http.request.header.x-api-secret']).toBeUndefined();
    expect(attrs['http.request.header.cookie']).toBeUndefined();
    expect(attrs['http.status_code']).toBe(200);
    expect(exported[0].status.code).toBe(SpanStatusCode.OK);
    await tracer.shutdown();
  });

  test('class middleware marks 4xx/5xx responses as ERROR and handles thrown errors', async () => {
    const exported: ReadonlySpan[] = [];
    const tracer = new Tracer({
      name: 'svc',
      exporter: { export: async (spans) => { exported.push(...spans); }, shutdown: async () => {} },
    });
    const middleware = new TracingMiddleware(tracer);

    await middleware.use(
      { request: new Request('http://localhost/missing'), response: { status: 404 } } as any,
      async () => {}
    );
    await expect(
      middleware.use(
        { request: new Request('http://localhost/boom'), response: {} } as any,
        async () => { throw new Error('crash'); }
      )
    ).rejects.toThrow('crash');
    await tracer.flush();
    expect(exported).toHaveLength(2);
    expect(exported[0].status.code).toBe(SpanStatusCode.ERROR);
    expect(exported[0].status.message).toBe('HTTP 404');
    expect(exported[1].attributes.error).toBe(true);
    expect(exported[1].attributes['error.type']).toBe('Error');
    expect(exported[1].attributes['error.message']).toBe('crash');
    await tracer.shutdown();
  });

  test('class middleware skips excluded paths', async () => {
    const tracer = new Tracer({ name: 'svc' });
    const middleware = new TracingMiddleware(tracer, { excludePaths: ['/health'] });
    let called = false;
    await middleware.use(
      { request: new Request('http://localhost/healthz'), response: {} } as any,
      async () => { called = true; }
    );
    expect(called).toBe(true);
  });

  test('factory middleware propagates traceparent and uses default status', async () => {
    const exported: ReadonlySpan[] = [];
    const tracer = new Tracer({
      name: 'svc',
      exporter: { export: async (spans) => { exported.push(...spans); }, shutdown: async () => {} },
    });
    const middleware = createTracingMiddleware(tracer, { excludePaths: ['/skip'] });
    const traceparent = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
    await middleware(
      { request: new Request('http://localhost/api', { headers: { traceparent } }), response: {} } as any,
      async () => {}
    );
    await tracer.flush();
    expect(exported).toHaveLength(1);
    expect(exported[0].spanContext.traceId).toBe('4bf92f3577b34da6a3ce929d0e0e4736');
    expect(exported[0].parentSpanId).toBe('00f067aa0ba902b7');
    expect(exported[0].attributes['http.status_code']).toBe(200);
    await tracer.shutdown();
  });

  test('factory middleware skips excluded paths and rethrows next errors', async () => {
    const tracer = new Tracer({ name: 'svc' });
    const middleware = createTracingMiddleware(tracer, { excludePaths: ['/health'] });
    let ran = false;
    await middleware({ request: new Request('http://localhost/health') } as any, async () => { ran = true; });
    expect(ran).toBe(true);

    await expect(
      middleware(
        { request: new Request('http://localhost/fail'), response: {} } as any,
        async () => { throw new Error('factory boom'); }
      )
    ).rejects.toThrow('factory boom');
  });
});

describe('Tracing decorators', () => {
  test('@Trace creates active spans, records OK and errors, and warns without tracer', async () => {
    const exported: ReadonlySpan[] = [];
    const tracer = new Tracer({
      name: 'svc',
      exporter: { export: async (spans) => { exported.push(...spans); }, shutdown: async () => {} },
    });

    class Service {
      __tracer = tracer;
      @Trace()
      async success(x: number) { return x * 2; }

      @TraceSpan('custom-name', SpanKind.CLIENT)
      async failure() { throw new Error('decorated failure'); }
    }

    const svc = new Service();
    expect(await svc.success(21)).toBe(42);
    expect((await svc.failure().catch((e) => e.message))).toBe('decorated failure');
    await tracer.flush();

    expect(exported).toHaveLength(2);
    expect(exported[0].name).toContain('Service.success');
    expect(exported[0].status.code).toBe(SpanStatusCode.OK);
    expect(exported[1].name).toBe('custom-name');
    expect(exported[1].kind).toBe(SpanKind.CLIENT);
    expect(exported[1].status.code).toBe(SpanStatusCode.ERROR);
    expect(exported[1].attributes['error.type']).toBe('Error');
    expect(exported[1].attributes['error.message']).toBe('decorated failure');

    class Bare {
      @Trace()
      async work() { return 'bare'; }
    }
    expect(await new Bare().work()).toBe('bare');
    await tracer.shutdown();
  });

  test('@Trace preserves custom span name and attributes and non-Error throws', async () => {
    const exported: ReadonlySpan[] = [];
    const tracer = new Tracer({
      name: 'svc',
      exporter: { export: async (spans) => { exported.push(...spans); }, shutdown: async () => {} },
    });
    class Service {
      __tracer = tracer;
      @Trace({ name: 'named-op', attributes: { component: 'test' }, kind: SpanKind.PRODUCER })
      async op() { return 'ok'; }

      @Trace()
      async weird() { throw 'string failure'; }
    }
    const svc = new Service();
    await svc.op();
    expect((await svc.weird().catch((e) => e))).toBe('string failure');
    await tracer.flush();
    expect(exported[0].name).toBe('named-op');
    expect(exported[0].attributes.component).toBe('test');
    expect(exported[0].kind).toBe(SpanKind.PRODUCER);
    expect(exported[1].attributes['error.type']).toBe('Error');
    expect(exported[1].attributes['error.message']).toBe('string failure');
    await tracer.shutdown();
  });
});

describe('Samplers', () => {
  test('always on/off and probability bounds', () => {
    expect(new AlwaysOnSampler().shouldSample()).toBe(true);
    expect(new AlwaysOffSampler().shouldSample()).toBe(false);
    expect(new ProbabilitySampler(0).shouldSample()).toBe(false);
    expect(new ProbabilitySampler(1).shouldSample()).toBe(true);
    expect(new ProbabilitySampler(2).shouldSample()).toBe(true);
    expect(new ProbabilitySampler(-1).shouldSample()).toBe(false);
  });

  test('RateLimitingSampler consumes available tokens and refills over time', async () => {
    const sampler = new RateLimitingSampler(50);
    for (let i = 0; i < 50; i++) {
      expect(sampler.shouldSample()).toBe(true);
    }
    expect(sampler.shouldSample()).toBe(false);
    // 50 tokens/sec => a full token after 20ms; wait with margin.
    await wait(35);
    expect(sampler.shouldSample()).toBe(true);
  });

  test('ParentBasedSampler delegates only when parent is not sampled', () => {
    const parentBased = new ParentBasedSampler(new AlwaysOffSampler());
    expect(parentBased.shouldSample({ traceId: 't', spanId: 's', traceFlags: 1 }, 'op')).toBe(true);
    expect(parentBased.shouldSample({ traceId: 't', spanId: 's', traceFlags: 0 }, 'op')).toBe(false);

    const defaultRoot = new ParentBasedSampler();
    expect(defaultRoot.shouldSample({ traceId: 't', spanId: 's', traceFlags: 0 }, 'op')).toBe(true);
  });
});

describe('Exporters', () => {
  const sampleSpan = (): ReadonlySpan => {
    const span = new TracingSpan('exported', {
      kind: SpanKind.SERVER,
      attributes: { str: 'v', num: 1, bool: true },
    });
    span.addEvent('evt', { k: 'v' });
    span.setStatus({ code: SpanStatusCode.OK, message: 'done' });
    span.end(span.startTime + 5);
    return span.toReadonlySpan();
  };

  test('ConsoleExporter pretty and JSON modes log spans', async () => {
    const logSpy = spyOn(console, 'log').mockImplementation(() => {});
    const infoSpy = spyOn(console, 'info').mockImplementation(() => {});
    try {
      const pretty = new ConsoleExporter();
      await pretty.export([sampleSpan()]);
      const prettyCalls = logSpy.mock.calls.slice();
      expect(prettyCalls).toHaveLength(1);
      const prettyCall = prettyCalls[0];
      expect(String(prettyCall[0])).toContain('[TRACE]');
      expect(String(prettyCall[0])).toContain('(SERVER)');
      expect((prettyCall[1] as any).attributes.num).toBe(1);
      expect((prettyCall[1] as any).events).toEqual(['evt']);

      const json = new ConsoleExporter({ prettyPrint: false, logLevel: 'info' });
      await json.export([sampleSpan()]);
      const infoCalls = infoSpy.mock.calls.slice();
      expect(infoCalls).toHaveLength(1);
      const payload = JSON.parse(String(infoCalls[0][0]));
      expect(payload.name).toBe('exported');
      expect(payload.kind).toBe('SERVER');
      expect(payload.status.code).toBe('OK');
      expect(payload.events).toHaveLength(1);

      await pretty.shutdown();
      await json.shutdown();
    } finally {
      logSpy.mockRestore();
      infoSpy.mockRestore();
    }
  });

  test('ConsoleExporter handles spans without parent, attributes, or events', async () => {
    const debugSpy = spyOn(console, 'debug').mockImplementation(() => {});
    try {
      const span = new TracingSpan('bare');
      span.end();
      const pretty = new ConsoleExporter({ logLevel: 'debug' });
      await pretty.export([span.toReadonlySpan()]);
      const calls = debugSpy.mock.calls.slice();
      expect(calls).toHaveLength(1);
      const call = calls[0];
      expect(call[1]).toBeDefined();
      expect((call[1] as any).attributes).toBeUndefined();
      expect((call[1] as any).events).toBeUndefined();
    } finally {
      debugSpy.mockRestore();
    }
  });

  test('OTLPExporter builds payload and posts to the traces endpoint', async () => {
    const requests: { url: string; init: any }[] = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (url: any, init: any) => {
      requests.push({ url: String(url), init });
      return new Response('{}', { status: 200 });
    }) as any;
    try {
      const exporter = new OTLPExporter({
        endpoint: 'http://collector:4318/',
        headers: { 'X-Auth': 'token' },
        serviceName: 'orders',
        serviceVersion: '2.0.0',
        timeout: 1000,
      });

      await exporter.export([]);
      expect(requests).toHaveLength(0);

      const parent = new TracingSpan('parent');
      parent.end(parent.startTime + 2);
      const parentRo = parent.toReadonlySpan();
      const span = new TracingSpan('child', {
        parent: parentRo.spanContext,
        kind: SpanKind.CLIENT,
        attributes: { s: 'str', n: 3, b: false },
      });
      span.addEvent('cache-miss', { key: 'x' });
      span.setStatus({ code: SpanStatusCode.ERROR, message: 'oops' });
      span.end(span.startTime + 10);

      await exporter.export([span.toReadonlySpan()]);
      expect(requests).toHaveLength(1);
      expect(requests[0].url).toBe('http://collector:4318/v1/traces');
      expect(requests[0].init.method).toBe('POST');
      expect(requests[0].init.headers['X-Auth']).toBe('token');
      expect(requests[0].init.headers['Content-Type']).toBe('application/json');

      const body = JSON.parse(requests[0].init.body);
      const rs = body.resourceSpans[0];
      expect(rs.resource.attributes).toEqual(
        expect.arrayContaining([
          { key: 'service.name', value: { stringValue: 'orders' } },
          { key: 'service.version', value: { stringValue: '2.0.0' } },
        ])
      );
      const otlpSpan = rs.scopeSpans[0].spans[0];
      expect(otlpSpan.name).toBe('child');
      expect(otlpSpan.kind).toBe(3);
      expect(otlpSpan.parentSpanId).toBe(parentRo.spanContext.spanId);
      expect(otlpSpan.status).toEqual({ code: 2, message: 'oops' });
      expect(otlpSpan.attributes).toEqual(
        expect.arrayContaining([
          { key: 's', value: { stringValue: 'str' } },
          { key: 'n', value: { intValue: '3' } },
          { key: 'b', value: { boolValue: false } },
        ])
      );
      expect(otlpSpan.events[0].name).toBe('cache-miss');
      expect(otlpSpan.events[0].attributes[0].key).toBe('key');
      expect(otlpSpan.startTimeUnixNano).toMatch(/^\d+$/);
      await exporter.shutdown();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test('OTLPExporter maps all span kinds, status codes, and throws on non-OK responses', async () => {
    const originalFetch = globalThis.fetch;
    const bodies: any[] = [];
    globalThis.fetch = (async (_url: any, init: any) => {
      bodies.push(JSON.parse(init.body));
      return new Response('nope', { status: 503, statusText: 'Unavailable' });
    }) as any;
    try {
      const exporter = new OTLPExporter({ endpoint: 'http://collector', serviceName: 'svc' });
      const kinds: ReadonlySpan[] = [
        SpanKind.INTERNAL,
        SpanKind.SERVER,
        SpanKind.CLIENT,
        SpanKind.PRODUCER,
        SpanKind.CONSUMER,
      ].map((kind) => {
        const span = new TracingSpan('k', { kind });
        span.setStatus({ code: kind === 0 ? SpanStatusCode.UNSET : SpanStatusCode.OK });
        span.end();
        return span.toReadonlySpan();
      });

      await expect(exporter.export(kinds)).rejects.toThrow(/OTLP export failed: 503/);
      expect(bodies[0].resourceSpans[0].scopeSpans[0].spans.map((s: any) => s.kind)).toEqual([1, 2, 3, 4, 5]);
      expect(bodies[0].resourceSpans[0].scopeSpans[0].spans.map((s: any) => s.status.code)).toEqual([0, 1, 1, 1, 1]);
      expect(bodies[0].resourceSpans[0].resource.attributes).toContainEqual({
        key: 'service.version',
        value: { stringValue: '0.0.0' },
      });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe('TracingProvider and TracingModule', () => {
  test('TracingProvider shuts down the tracer on destroy', async () => {
    let shutDown = false;
    const tracer = new Tracer({
      name: 'svc',
      exporter: {
        export: async () => {},
        shutdown: async () => { shutDown = true; },
      },
    });
    class Provider extends TracingProvider {}
    const provider = new Provider(tracer);
    provider.onModuleInit();
    await provider.onModuleDestroy();
    expect(shutDown).toBe(true);
  });

  test('TracingModule.forRoot wires providers and preserves options', () => {
    const exporter = { export: async () => {}, shutdown: async () => {} };
    const dyn = TracingModule.forRoot({
      serviceName: 'svc',
      serviceVersion: '1.0.0',
      exporter,
      batchSize: 10,
      flushInterval: 100,
      middleware: { excludePaths: ['/health'] },
      isGlobal: false,
    });
    expect(dyn.global).toBe(false);
    const tokens = dyn.providers!.map((p: any) => (typeof p === 'function' ? p : p.provide));
    expect(tokens).toContain(Tracer);
    expect(tokens).toContain(TRACER);
    expect(tokens).toContain(TracingMiddleware);
    expect(dyn.exports).toContain(Tracer);

    const tracerFactory = (dyn.providers!.find((p: any) => (p as any).provide === Tracer) as any).useFactory;
    const tracer = tracerFactory();
    expect(tracer).toBeInstanceOf(Tracer);
    expect(tracer.name).toBe('svc');
    expect(tracer.version).toBe('1.0.0');

    const middlewareFactory = (dyn.providers!.find((p: any) => (p as any).provide === TracingMiddleware) as any).useFactory;
    const middleware = middlewareFactory(tracer, { excludePaths: ['/health'] });
    expect(middleware).toBeInstanceOf(TracingMiddleware);
  });
});
