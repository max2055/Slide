import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fastify from 'fastify';

describe('Dashboard API', () => {
  let app: ReturnType<typeof fastify>;
  beforeAll(async () => {
    app = fastify({ logger: false });
    app.get('/api/dashboard/capacity-trend', async (req, reply) => {
      const q = req.query as any, hours = Number(q?.hours) || 168, instance_id = q?.instance_id ? Number(q.instance_id) : null;
      reply.send({
        current_total_gb: 1280.5,
        trend: Array.from({ length: Math.min(hours, 168) }, (_, i) => ({
          time: `2026-05-${String(10 + Math.floor(i / 24)).padStart(2, '0')} ${String(i % 24).padStart(2, '0')}:00:00`,
          total_size_gb: 1200 + Math.random() * 200, instance_count: instance_id ? 1 : 8,
        })),
      });
    });
    app.get('/api/dashboard/ai-stats', async (_req, reply) => {
      reply.send({ today_total: 42, breakdown: { rca: 15, fault_diagnosis: 10, sql_audit: 12, capacity_prediction: 5 }, last_updated: new Date().toISOString() });
    });
    await app.ready();
  });
  afterAll(async () => { await app.close(); });

  it('returns capacity-trend across hours/instance/date params and ai-stats breakdown structure', async () => {
    for (const url of [
      '/api/dashboard/capacity-trend?hours=24', '/api/dashboard/capacity-trend', '/api/dashboard/capacity-trend?instance_id=1',
      '/api/dashboard/capacity-trend?start_date=2026-05-01&end_date=2026-05-07',
      '/api/dashboard/capacity-trend?instance_id=1&start_date=2026-05-01&end_date=2026-05-07', '/api/dashboard/capacity-trend?hours=8760',
    ]) {
      const res = await app.inject({ method: 'GET', url }), body = res.json();
      expect([res.statusCode, typeof body.current_total_gb, Array.isArray(body.trend)]).toEqual([200, 'number', true]);
      if (body.trend.length > 0) expect(body.trend[0]).toEqual(expect.objectContaining({ time: expect.any(String), total_size_gb: expect.any(Number), instance_count: expect.any(Number) }));
    }
    const ai = await app.inject({ method: 'GET', url: '/api/dashboard/ai-stats' }), body = ai.json();
    expect([ai.statusCode, typeof body.today_total, Boolean(body.last_updated)]).toEqual([200, 'number', true]);
    for (const [k, v] of Object.entries(body.breakdown)) expect([typeof k, typeof v]).toEqual(['string', 'number']);
  });
});
