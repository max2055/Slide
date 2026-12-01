import { createHash } from 'node:crypto';
import type { Pool, RowDataPacket } from 'mysql2/promise';
import type { ActorContext } from '../../auth/actor-context.js';
import { hasPermission } from '../../auth/require-permission.js';
import { TemplateTriggerDeleteSchema, TemplateTriggerPublishSchema, TriggerRuleVersionSchema, TRIGGER_LIMITS } from '../../contracts/metrics/triggers.js';
import { metricKey } from '../policy/model.js';
import { TemplateDraftAggregateSchema } from '../../contracts/metrics/templates.js';
import { MySqlTemplateRepository } from '../templates/mysql-repository.js';
import { connectionTemplatePool } from '../templates/binding-service.js';
import type { BindingSqlConnection } from '../bindings/mysql-host.js';
import type { PackageRegistry } from '../packages/model.js';
import { stable } from '../packages/model.js';
import { MetricTemplateService } from '../templates/service.js';
import { discoveryPublication } from '../templates/discovery.js';
import { inheritTemplate, mergeTemplateTriggers } from '../templates/inheritance.js';
import { referencedTriggerItems, triggerDependencyFields, triggerRuleContentHash } from './model.js';
import { mysqlTriggerCatalog } from './persistence.js';
import { rule } from '../policy/model.js';

export class TriggerPublicationService {
  constructor(
    private readonly pool: Pool,
    private readonly registry: PackageRegistry,
    private readonly reload: (
      actor: ActorContext,
      c: BindingSqlConnection,
      locking?: boolean,
    ) => Promise<ActorContext>,
  ) {}

  async publish(actor: ActorContext, templateId: string, raw: unknown) {
    const input = TemplateTriggerPublishSchema.parse(raw);
    const c = await this.pool.getConnection();
    let reusable = false,
      commitUnknown = false;
    try {
      await c.execute('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');
      await c.beginTransaction();
      const check = async (locking = true) => {
        const live = await this.reload(actor, c, locking);
        rule(hasPermission(new Set(live.permissions), 'metric:manage'), 'TRIGGER_FORBIDDEN', 403);
        return live;
      };
      await check(false);
      await c.execute('SELECT template_id FROM monitoring_templates WHERE template_id = ? FOR UPDATE', [
        templateId,
      ]);
      const live = await check();
      const repository = new MySqlTemplateRepository(connectionTemplatePool(c));
      const template = await repository.getTemplate(templateId);
      rule(template, 'TEMPLATE_NOT_FOUND', 404);
      rule(template.current_published_version === input.expected_version, 'TEMPLATE_REVISION_CONFLICT', 409);
      const current = await repository.getVersion(templateId, input.expected_version);
      rule(
        current && current.content_hash === input.expected_content_hash && current.status === 'published',
        'TEMPLATE_REVISION_CONFLICT',
        409,
      );
      const item = current.items.find((i) => i.item_id === input.item_id);
      rule(item, 'TRIGGER_ITEM_UNKNOWN', 422);
      const references = referencedTriggerItems(item.item_id, input.problem, input.recovery);
      if (references.length) {
        rule(references.length <= TRIGGER_LIMITS.max_nodes, 'TRIGGER_EXPRESSION_BUDGET', 422);
        const releases = this.registry.list();
        const definitions = releases.length ? [...this.registry.catalog(releases[0].package), ...releases.flatMap(r => r.extensions)] : [];
        const keys = new Set<string>();
        for (const id of [item.item_id, ...references]) {
          const operand = current.items.find(candidate => candidate.item_id === id);
          rule(operand, 'TRIGGER_ITEM_UNKNOWN', 422);
          const key = metricKey(operand.canonical_metric);
          const definition = definitions.find(candidate => metricKey(candidate) === key);
          rule(definition && !definition.dimensions.keys.length && !Object.keys(operand.dimensions).length
            && ['float64', 'int64', 'uint64'].includes(definition.value_type), 'TRIGGER_COMPOSITE_SCALAR_REQUIRED', 422);
          rule(!keys.has(key), 'TRIGGER_ITEM_AMBIGUOUS', 422);
          keys.add(key);
        }
      }
      const draft = await repository.getDraft(templateId);
      rule(draft, 'TEMPLATE_NOT_FOUND', 404);
      // Never discard someone else's unpublished edits.
      const { package_composition: _composition, ...aggregate } = current.aggregate;
      const inherited = draft.aggregate.base ? await inheritTemplate(repository, templateId, draft.aggregate) : null;
      const effective = inherited?.aggregate ?? draft.aggregate;
      rule(stable({ ...effective, ...discoveryPublication(effective), ...(inherited ? { inheritance: inherited.origins } : {}) })
        === stable(aggregate), 'TEMPLATE_DRAFT_CONFLICT', 409);
      const severity = input.severity ?? 'warning';
      const scope = `item:${item.item_id}`;
      const identity = `${templateId}\0${item.item_id}${severity === 'critical' ? '\0critical' : ''}`;
      const defaultRuleId = `trg-${createHash('sha256').update(identity).digest('hex').slice(0, 40)}`;
      const replaced = new Set<string>();
      const catalog = mysqlTriggerCatalog(c);
      for (const ref of aggregate.triggers.filter(ref => ref.scope === scope)) {
        const existing = await catalog.getVersion(ref.rule_id, ref.version);
        rule(existing, 'TRIGGER_RULE_NOT_FOUND', 422);
        if ((existing.severity ?? 'warning') === severity) replaced.add(ref.rule_id);
      }
      // Copies and inherited rules keep their stable IDs when revised. Lock the
      // first version so publishers in different templates serialize new versions.
      const ruleId = replaced.size === 1 ? [...replaced][0] : defaultRuleId;
      if (replaced.size) await c.execute(
        'SELECT version FROM metric_trigger_rule_versions WHERE rule_id = ? ORDER BY version LIMIT 1 FOR UPDATE',
        [ruleId],
      );
      const [rows] = await c.execute<RowDataPacket[]>(
        'SELECT COALESCE(MAX(version),0) AS version FROM metric_trigger_rule_versions WHERE rule_id = ?',
        [ruleId],
      );
      const version = Number(rows[0].version) + 1;
      const body = {
        rule_id: ruleId,
        version,
        scope,
        metric: item.canonical_metric,
        unit: item.unit,
        ...(severity === 'critical' ? { severity } : {}),
        ...triggerDependencyFields(input.dependencies),
        parameters: input.parameters,
        problem: input.problem,
        ...(input.recovery_mode ? { recovery_mode: input.recovery_mode } : {}),
        ...(input.allow_manual_close !== undefined ? { allow_manual_close: input.allow_manual_close } : {}),
        ...(input.recovery ? { recovery: input.recovery } : {}),
        quality: input.quality,
        clock: input.clock,
      };
      const publishedRule = TriggerRuleVersionSchema.parse({
        ...body,
        content_hash: triggerRuleContentHash(body),
      });
      // Reuse the resolver's parameter/expression checks before publishing a reference.
      const { validatePublishedTrigger } = await import('./resolve.js');
      validatePublishedTrigger(publishedRule);
      await c.execute(
        'INSERT INTO metric_trigger_rule_versions(rule_id,version,template_id,payload) VALUES(?,?,?,?)',
        [ruleId, version, templateId, JSON.stringify(publishedRule)],
      );
      const next = TemplateDraftAggregateSchema.parse({
        ...draft.aggregate,
        triggers: mergeTemplateTriggers(
          draft.aggregate.triggers.filter(ref => ref.scope !== scope || !replaced.has(ref.rule_id)),
          [{ rule_id: ruleId, version, scope: publishedRule.scope }],
        ),
      });
      const service = new MetricTemplateService(repository, this.registry);
      const updated = await service.updateDraft(live, templateId, {
        expected_draft_revision: draft.revision,
        aggregate: next,
      });
      const publication = await service.publish(live, templateId, {
        expected_draft_revision: updated.revision,
        expected_revision: template.revision,
      });
      await check();
      await c.execute('INSERT INTO metric_policy_audit(target,payload) VALUES(?,?)', [
        `template:${templateId}`,
        JSON.stringify({
          action: 'trigger_published',
          actor_id: actor.userId,
          rule_id: ruleId,
          rule_version: version,
          template_version: publication.version,
          request_id: actor.requestId,
        }),
      ]);
      await check();
      try {
        await c.commit();
        reusable = true;
      } catch {
        commitUnknown = true;
        throw new Error('TRIGGER_PUBLICATION_OUTCOME_UNKNOWN');
      }
      return {
        template_id: templateId,
        version: publication.version,
        content_hash: publication.content_hash,
        rule: publishedRule,
      };
    } catch (error) {
      if (!reusable && !commitUnknown) {
        try {
          await c.rollback();
          reusable = true;
        } catch {
          /* discard */
        }
      }
      throw error;
    } finally {
      if (reusable) c.release();
      else c.destroy();
    }
  }

  async remove(actor: ActorContext, templateId: string, raw: unknown) {
    const input = TemplateTriggerDeleteSchema.parse(raw);
    const c = await this.pool.getConnection();
    let reusable = false,
      commitUnknown = false;
    try {
      await c.execute('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');
      await c.beginTransaction();
      const check = async (locking = true) => {
        const live = await this.reload(actor, c, locking);
        rule(hasPermission(new Set(live.permissions), 'metric:manage'), 'TRIGGER_FORBIDDEN', 403);
        return live;
      };
      await check(false);
      await c.execute('SELECT template_id FROM monitoring_templates WHERE template_id = ? FOR UPDATE', [
        templateId,
      ]);
      const live = await check();
      const repository = new MySqlTemplateRepository(connectionTemplatePool(c));
      const template = await repository.getTemplate(templateId);
      rule(template, 'TEMPLATE_NOT_FOUND', 404);
      rule(template.current_published_version === input.expected_version, 'TEMPLATE_REVISION_CONFLICT', 409);
      const current = await repository.getVersion(templateId, input.expected_version);
      rule(
        current && current.content_hash === input.expected_content_hash && current.status === 'published',
        'TEMPLATE_REVISION_CONFLICT',
        409,
      );
      const draft = await repository.getDraft(templateId);
      rule(draft, 'TEMPLATE_NOT_FOUND', 404);
      const { package_composition: _composition, ...aggregate } = current.aggregate;
      const inherited = draft.aggregate.base ? await inheritTemplate(repository, templateId, draft.aggregate) : null;
      const effective = inherited?.aggregate ?? draft.aggregate;
      rule(stable({ ...effective, ...discoveryPublication(effective), ...(inherited ? { inheritance: inherited.origins } : {}) })
        === stable(aggregate), 'TEMPLATE_DRAFT_CONFLICT', 409);
      const existsInDraft = draft.aggregate.triggers.some(ref => ref.rule_id === input.rule_id);
      if (!existsInDraft) {
        const existsInherited = aggregate.triggers.some(ref => ref.rule_id === input.rule_id);
        rule(false, existsInherited ? 'TRIGGER_INHERITED_IMMUTABLE' : 'TRIGGER_RULE_NOT_FOUND', 422);
      }
      const next = TemplateDraftAggregateSchema.parse({
        ...draft.aggregate,
        triggers: draft.aggregate.triggers.filter(ref => ref.rule_id !== input.rule_id),
      });
      const nextInherited = next.base ? await inheritTemplate(repository, templateId, next) : null;
      const nextEffectiveTriggers = nextInherited?.aggregate.triggers ?? next.triggers;
      const restoredInherited = nextEffectiveTriggers.find(ref => ref.rule_id === input.rule_id) ?? null;

      if (!restoredInherited) {
        const catalog = mysqlTriggerCatalog(c);
        for (const ref of aggregate.triggers.filter(ref => ref.rule_id !== input.rule_id)) {
          const existing = await catalog.getVersion(ref.rule_id, ref.version);
          if (existing?.dependencies?.includes(input.rule_id)) {
            rule(false, 'TRIGGER_DEPENDENCY_IN_USE', 422);
          }
        }
        // Check cross-resource alert dependencies referencing this rule before deleting.
        const [depRows] = await c.execute<RowDataPacket[]>(
          'SELECT id, payload AS dep_payload FROM alert_dependencies FOR SHARE',
        );
        for (const row of depRows) {
          const dep = typeof row.dep_payload === 'string' ? JSON.parse(row.dep_payload) : row.dep_payload;
          if (!dep || dep.disabled) continue;
          if (dep.upstream?.rule_id === input.rule_id || dep.downstream?.rule_id === input.rule_id) {
            rule(false, 'TRIGGER_DEPENDENCY_IN_USE', 422);
          }
        }
        // Block deletion while open episodes exist so rules with manual-close disabled
        // cannot strand unrecoverable alerts or permanently suppress downstream rules.
        const [openEpisodes] = await c.execute<RowDataPacket[]>(
          `SELECT episode_id, payload AS episode_payload FROM metric_trigger_episodes
           WHERE JSON_UNQUOTE(JSON_EXTRACT(payload, '$.rule_id')) = ?
             AND JSON_UNQUOTE(JSON_EXTRACT(payload, '$.state')) = 'open'
           LIMIT 1 FOR SHARE`,
          [input.rule_id],
        );
        const hasOpenEpisode = openEpisodes.some(row => {
          const ep = typeof row.episode_payload === 'string' ? JSON.parse(row.episode_payload) : row.episode_payload;
          return ep?.state === 'open' && ep?.rule_id === input.rule_id;
        });
        rule(!hasOpenEpisode, 'TRIGGER_OPEN_EPISODES_EXIST', 409);
      }

      const service = new MetricTemplateService(repository, this.registry);
      const updated = await service.updateDraft(live, templateId, {
        expected_draft_revision: draft.revision,
        aggregate: next,
      });
      const publication = await service.publish(live, templateId, {
        expected_draft_revision: updated.revision,
        expected_revision: template.revision,
      });
      await check();
      await c.execute('INSERT INTO metric_policy_audit(target,payload) VALUES(?,?)', [
        `template:${templateId}`,
        JSON.stringify({
          action: restoredInherited ? 'trigger_override_removed' : 'trigger_deleted',
          actor_id: actor.userId,
          rule_id: input.rule_id,
          ...(restoredInherited ? { restored_rule_version: restoredInherited.version } : {}),
          template_version: publication.version,
          request_id: actor.requestId,
        }),
      ]);
      await check();
      try {
        await c.commit();
        reusable = true;
      } catch {
        commitUnknown = true;
        throw new Error('TRIGGER_PUBLICATION_OUTCOME_UNKNOWN');
      }
      return {
        template_id: templateId,
        version: publication.version,
        content_hash: publication.content_hash,
        deleted_rule_id: input.rule_id,
        outcome: restoredInherited ? ('restored_inherited' as const) : ('deleted' as const),
        ...(restoredInherited ? { restored_rule: restoredInherited } : {}),
      };
    } catch (error) {
      if (!reusable && !commitUnknown) {
        try {
          await c.rollback();
          reusable = true;
        } catch {
          /* discard */
        }
      }
      throw error;
    } finally {
      if (reusable) c.release();
      else c.destroy();
    }
  }
}
