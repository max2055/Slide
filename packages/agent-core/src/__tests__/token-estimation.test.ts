import { afterEach, expect, it, vi } from 'vitest';
import { conservativePromptEstimate, estimateWithProvider, FamilyTokenCounter, FAMILY_TOKENIZER_VERSION } from '../token-estimation.js';
import { resolveContextConfig } from '../model-context.js';
import { ContextManager } from '../runtime/context-manager.js';
import { AgentRunner } from '../runner.js';
import { OpenAIProvider } from '../openai-provider.js';
import { Session } from '../session.js';
import type { AgentRunSpec, LLMProvider, Message } from '../types.js';
import { evaluateTokenCalibration } from './helpers/token-calibration.js';
import { FIXTURE_OPENAI_AUTH, makeProvider, makeReply, makeRunSpec } from './test-helpers.js';

const messages: Message[] = [{ role: 'user', content: '中文 / English / SELECT 1 / {"状态":"待分析"}' }];
const spec = (extra: Partial<AgentRunSpec> = {}) => makeRunSpec({ initialMessages: messages, maxIterations: 2, ...extra });
const prov = (countPromptTokens?: LLMProvider['countPromptTokens']) =>
  makeProvider({ countPromptTokens, chat: async () => makeReply('complete'), chatStream: async () => { throw new Error('unused'); } });
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

it('freezes 140 calibration samples with 0% underestimation and calibrates CJK/JSON without byte-bound over-rejection', () => {
  const report = evaluateTokenCalibration();
  expect(report.sampleCount).toBe(140);
  expect(report.methods['family-tokenizer']).toMatchObject({ groundTruthSamples: 100, underestimationRate: 0, rawP50AbsoluteRelativeError: 0, rawP95AbsoluteRelativeError: 0 });
  expect([report.methods['conservative-heuristic'].groundTruthSamples, report.methods['conservative-heuristic'].underestimationRate, report.methods.exact.groundTruthSamples]).toEqual([100, 0, 0]);
  expect(report.samples.filter(s => ['unknown', 'image'].includes(s.category)).every(s => s.method === 'conservative-heuristic' && s.groundTruth === null && s.relativeError === null)).toBe(true);

  const counter = new FamilyTokenCounter();
  const special: Message[] = [{ role: 'user', content: '<|endoftext|> e\u0301 🧪 中文'.repeat(100) }];
  const est = counter.count(special, [], 'gpt-4o')!;
  expect([est.method, est.version.includes(FAMILY_TOKENIZER_VERSION), est.tokens >= conservativePromptEstimate(special, []).tokens]).toEqual(['family-tokenizer', true, true]);

  const calibrated = new FamilyTokenCounter({ calibrated: true });
  const cjkJson: Message[] = [{ role: 'user', content: JSON.stringify({ instance: '订单核心库', sql: 'SELECT order_id, status, updated_at FROM orders WHERE status = "pending" ORDER BY updated_at DESC LIMIT 100', notes: '数据库连接池阻塞排查与慢查询根因分析'.repeat(80) }) }];
  const cal = calibrated.count(cjkJson, [], 'gpt-4o')!;
  expect([cal.method, cal.calibrated, cal.tokens > cal.rawTokens, cal.tokens < conservativePromptEstimate(cjkJson, [], 'gpt-4o').tokens * 0.7]).toEqual(['family-tokenizer', true, true, true]);
  expect(estimateWithProvider(cjkJson, [], 'gpt-4o', prov((m, t, model) => calibrated.count(m, t, model ?? 'gpt-4o'))).tokens).toBe(cal.tokens);
});

it('degrades invalid/failing counters safely, preserves legacy/structured counts, and bounds cache & provider provenance', () => {
  const mUndef = new ContextManager(spec(), prov(() => undefined));
  expect(mUndef.estimation).toBe('estimated');
  expect(mUndef.estimate(messages)).toMatchObject({ method: 'conservative-heuristic', model: 'test', version: 'utf8-upper-bound/v1', margin: { ratio: 0, fixedTokens: 0 }, fallbackReason: 'TOKENIZER_UNSUPPORTED' });

  const consTokens = conservativePromptEstimate(messages, []).tokens;
  for (const v of [0, NaN, Infinity, -1, 1.1, Number.MAX_SAFE_INTEGER + 1]) {
    expect(estimateWithProvider(messages, [], 'test', prov(() => v))).toMatchObject({ method: 'conservative-heuristic', fallbackReason: 'TOKENIZER_INVALID', tokens: consTokens });
  }
  const secretErr = 'secret-' + 'tok' + 'en';
  const failed = estimateWithProvider(messages, [], 'test', prov(() => { throw new Error(secretErr); }));
  expect([failed.fallbackReason, JSON.stringify(failed).includes(secretErr)]).toEqual(['TOKENIZER_FAILED', false]);
  expect(estimateWithProvider(messages, [], 'other-model', prov(() => 10))).toMatchObject({ fallbackReason: 'TOKENIZER_MODEL_MISMATCH' });
  expect(estimateWithProvider(messages, [], 'test', prov((() => ({ tokens: 1, rawTokens: 500, method: 'exact', model: 'test', version: 'test-v1', margin: { ratio: 0.1, fixedTokens: 10, floorTokens: 0 } })) as any))).toMatchObject({ fallbackReason: 'TOKENIZER_INVALID' });

  const mLegacy = new ContextManager(spec(), prov(() => 70));
  expect([mLegacy.tokens(messages), mLegacy.estimation, mLegacy.lastEstimate]).toEqual([70, 'provider', expect.objectContaining({ method: 'exact', version: 'legacy-provider-counter/v1' })]);
  expect(estimateWithProvider(messages, [], 'test', prov(() => ({ tokens: 90, rawTokens: 70, method: 'exact', model: 'test', version: 'provider-count/v2', margin: { ratio: 0, fixedTokens: 20, floorTokens: 0 } })))).toMatchObject({ method: 'exact', tokens: 90 });

  let now = 1000; vi.spyOn(Date, 'now').mockImplementation(() => now);
  const counter = new FamilyTokenCounter();
  counter.count(messages, [], 'gpt-4o')!.tokens = 1;
  expect(counter.count(messages, [], 'gpt-4o')!.tokens).toBeGreaterThan(1);
  for (let i = 0; i < 70; i++) counter.count([{ role: 'user', content: String(i) }], [], 'gpt-4o');
  expect(counter.size).toBe(64);
  now += 300_001; counter.count(messages, [], 'gpt-4o'); expect(counter.size).toBe(1);
  counter.invalidate(); expect(counter.size).toBe(0);

  const native = new OpenAIProvider({ ...FIXTURE_OPENAI_AUTH, model: 'gpt-4o' });
  const alt = new OpenAIProvider({ ...FIXTURE_OPENAI_AUTH, model: 'gpt-4o', baseURL: 'https://api.openai.com.evil.test/v1' });
  expect([estimateWithProvider(messages, [], 'gpt-4o', native).method, estimateWithProvider(messages, [], 'gpt-4o', alt).method]).toEqual(['family-tokenizer', 'conservative-heuristic']);
  expect(native.countPromptTokens(messages, [], 'unknown-model')).toMatchObject({ method: 'conservative-heuristic', model: 'unknown-model' });
  expect(native.countPromptTokens([{ role: 'user', content: 'x'.repeat(1_000_001) }], [])).toMatchObject({ method: 'conservative-heuristic' });
  const media: Message[] = [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'https://example.test/huge.png' } }] }];
  expect(estimateWithProvider(media, [], 'test', prov(() => 1))).toMatchObject({ method: 'conservative-heuristic', fallbackReason: 'MEDIA_UNCALIBRATED' });
  expect(() => new ContextManager(spec(), prov(() => 1)).assertFits(media)).toThrow('Protected context exceeds input budget');

  vi.stubEnv('OPENAI_BASE_URL', 'https://custom.invalid/v1');
  const envP = new OpenAIProvider({ ...FIXTURE_OPENAI_AUTH, model: 'gpt-4o' });
  expect([envP.countPromptTokens(messages, [])?.method, envP.getModelCapabilities()]).toEqual(['conservative-heuristic', undefined]);

  const bound = conservativePromptEstimate(messages, [], 'test', 'TOKENIZER_UNSUPPORTED');
  const mBound = new ContextManager(spec(), prov(() => bound));
  expect([mBound.estimate(messages), mBound.estimation]).toEqual([bound, 'estimated']);
  for (const bad of [{ ...bound, tokens: bound.tokens - 1 }, { ...bound, rawTokens: -1 }, { ...bound, model: 'other' }, { ...bound, version: 'unrecognized' }, { ...bound, margin: { ...bound.margin, ratio: 0.1 } }, { ...bound, margin: { ...bound.margin, fixedTokens: 1 } }, { ...bound, margin: { ...bound.margin, floorTokens: 0 } }]) {
    expect(estimateWithProvider(messages, [], 'test', prov(() => bad))).toMatchObject({ fallbackReason: 'TOKENIZER_INVALID' });
  }
});

it('applies context window limits, session CJK budgets, and checkpointed estimate/reservation persistence', async () => {
  const p = prov(() => 2048);
  p.getModelCapabilities = model => ({ model: model!, contextWindowTokens: 4096, maxOutputTokens: 1024, source: 'configuration', version: 'fixture/v1' });
  const cm = new ContextManager(spec({ maxTokens: 1024 }), p);
  expect([cm.inputBudget, cm.watermark, cm.target, cm.requestReservation()]).toEqual([2048, 0.8, 0.5, 4096]);
  cm.assertFits(messages);
  p.countPromptTokens = () => 2049; expect(() => cm.assertFits(messages)).toThrow();
  expect(resolveContextConfig(spec({ contextWindowTokens: 3000, maxTokens: 500 }), p)).toMatchObject({ contextWindowTokens: 3000, maxTokens: 500 });
  expect(resolveContextConfig(spec({ contextWindowTokens: 200_000, maxTokens: 500 }), p).contextWindowTokens).toBe(4096);
  expect(resolveContextConfig(spec())).toMatchObject({ contextWindowTokens: 8192, source: 'conservative-fallback' });
  expect(() => resolveContextConfig(spec({ maxTokens: 1025 }), p)).toThrow('INVALID_MODEL_CONTEXT');
  expect(() => resolveContextConfig(spec({ contextWindowTokens: Infinity }), p)).toThrow('INVALID_MODEL_CONTEXT');

  expect(Session.estimateTokens('中文')).toBe(6);
  const session = new Session('test');
  session.addMessage('user', '中文'.repeat(100)); session.addMessage('assistant', 'old'); session.addMessage('user', 'new');
  const before = JSON.stringify(session.messages);
  expect([session.getHistory(undefined, 600).filter(m => m.role === 'user').map(m => m.content), JSON.stringify(session.messages)]).toEqual([['new'], before]);

  let checkpoint: any;
  const result = await new AgentRunner(prov(() => undefined)).run(spec({ checkpointCallback: async c => { checkpoint = c; } }));
  expect(result.runtimeState).toMatchObject({ usage: {}, unknownRequests: 1, reservedTokens: 8192 });
  expect(checkpoint.context_estimate_v1).toMatchObject({ method: 'conservative-heuristic', model: 'test' });
  expect(checkpoint.context_config_v1).toMatchObject({ contextWindowTokens: 8192, source: 'conservative-fallback' });
  expect(JSON.stringify(checkpoint.context_estimate_v1)).not.toContain('SELECT');
  const restored = await new AgentRunner(prov()).run(spec({ resumeCheckpoint: checkpoint, maxIterations: 3 }));
  expect(restored.runtimeState?.reservedTokens).toBeGreaterThanOrEqual(result.runtimeState!.reservedTokens);
});
