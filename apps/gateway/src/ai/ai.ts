import type { AppContext } from '../context.js';
import type { RequestLogDoc, SuggestionDoc } from '../types.js';
import { newId, nowIso } from '../util.js';

export function externalAiConfigured(ctx: AppContext): boolean {
  return Boolean(ctx.config.aiBaseUrl && ctx.config.aiApiKey && ctx.config.aiModel);
}

interface Draft {
  type: string;
  title: string;
  description: string;
  severity: SuggestionDoc['severity'];
  routeSlug: string | null;
  action: SuggestionDoc['action'];
}

/** 규칙 기반 분석: 외부 AI 키가 없어도 항상 동작합니다. */
export function ruleBasedDrafts(logs: RequestLogDoc[], routeSlugs: string[]): Draft[] {
  const drafts: Draft[] = [];
  const byRoute = new Map<string, RequestLogDoc[]>();
  for (const log of logs) {
    const list = byRoute.get(log.routeSlug) ?? [];
    list.push(log);
    byRoute.set(log.routeSlug, list);
  }

  for (const [slug, routeLogs] of byRoute) {
    const total = routeLogs.length;
    const errors = routeLogs.filter((log) => log.statusCode >= 500).length;
    const rateLimited = routeLogs.filter((log) => log.statusCode === 429).length;
    const authFailures = routeLogs.filter((log) => log.statusCode === 401 || log.statusCode === 403).length;
    const avgDuration = total ? routeLogs.reduce((sum, log) => sum + log.durationMs, 0) / total : 0;

    if (total >= 10 && errors / total >= 0.2) {
      drafts.push({
        type: 'error-rate-spike',
        title: `${slug} 라우트 오류율 급증`,
        description: `최근 ${total}건 중 ${errors}건(${Math.round((errors / total) * 100)}%)이 5xx 오류입니다. 업스트림 상태를 확인하고, 필요하면 라우트를 비활성화하십시오.`,
        severity: errors / total >= 0.5 ? 'critical' : 'warning',
        routeSlug: slug,
        action: { kind: 'none', value: null },
      });
    }
    if (total >= 5 && avgDuration >= 2000) {
      drafts.push({
        type: 'slow-route',
        title: `${slug} 라우트 응답 지연`,
        description: `평균 응답 시간이 ${Math.round(avgDuration)}ms입니다. 타임아웃을 ${Math.ceil(avgDuration * 2 / 1000) * 1000}ms로 늘리거나 업스트림 성능을 개선하십시오.`,
        severity: 'warning',
        routeSlug: slug,
        action: { kind: 'route.timeout', value: Math.ceil((avgDuration * 2) / 1000) * 1000 },
      });
    }
    if (rateLimited >= 5) {
      drafts.push({
        type: 'rate-limit-frequent',
        title: `${slug} 라우트 속도 제한 빈발`,
        description: `429 응답이 ${rateLimited}건 발생했습니다. 정상 트래픽이면 분당 제한을 상향하십시오.`,
        severity: 'warning',
        routeSlug: slug,
        action: { kind: 'route.rateLimit', value: null },
      });
    }
    if (authFailures >= 10) {
      drafts.push({
        type: 'auth-failure-frequent',
        title: `${slug} 라우트 인증 실패 다발`,
        description: `인증 실패(401/403)가 ${authFailures}건 발생했습니다. API 키 오용이나 공격 시도인지 확인하십시오.`,
        severity: 'critical',
        routeSlug: slug,
        action: { kind: 'none', value: null },
      });
    }
  }

  for (const slug of routeSlugs) {
    if (!byRoute.has(slug)) {
      drafts.push({
        type: 'unused-route',
        title: `${slug} 라우트 미사용`,
        description: '분석 기간 동안 호출이 없습니다. 더 이상 쓰지 않는 라우트면 비활성화하십시오.',
        severity: 'info',
        routeSlug: slug,
        action: { kind: 'route.disable', value: null },
      });
    }
  }
  return drafts;
}

/** OpenAI 호환 /chat/completions 추가 분석. 실패해도 규칙 기반 결과는 유지됩니다. */
async function externalDrafts(ctx: AppContext, logs: RequestLogDoc[]): Promise<Draft[]> {
  const summary = {
    total: logs.length,
    errors: logs.filter((log) => log.statusCode >= 500).length,
    rateLimited: logs.filter((log) => log.statusCode === 429).length,
    avgDurationMs: logs.length
      ? Math.round(logs.reduce((sum, log) => sum + log.durationMs, 0) / logs.length)
      : 0,
    byRoute: [...new Set(logs.map((log) => log.routeSlug))].map((slug) => {
      const routeLogs = logs.filter((log) => log.routeSlug === slug);
      return {
        slug,
        count: routeLogs.length,
        errors: routeLogs.filter((log) => log.statusCode >= 500).length,
        avgDurationMs: Math.round(
          routeLogs.reduce((sum, log) => sum + log.durationMs, 0) / Math.max(1, routeLogs.length),
        ),
      };
    }),
  };
  const base = (ctx.config.aiBaseUrl ?? '').replace(/\/$/, '');
  const response = await fetch(`${base}/chat/completions`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${ctx.config.aiApiKey}`,
    },
    body: JSON.stringify({
      model: ctx.config.aiModel,
      temperature: 0.2,
      messages: [
        {
          role: 'system',
          content:
            'You are an API gateway operations analyst. Reply ONLY with a JSON array of suggestions: ' +
            '[{"title":string,"description":string,"severity":"info"|"warning"|"critical","routeSlug":string|null}]. ' +
            'Write title and description in Korean. Maximum 5 items.',
        },
        { role: 'user', content: JSON.stringify(summary) },
      ],
    }),
    signal: AbortSignal.timeout(30000),
  });
  if (!response.ok) throw new Error(`외부 AI 응답 오류: ${response.status}`);
  const payload = (await response.json()) as {
    choices?: { message?: { content?: string } }[];
  };
  const content = payload.choices?.[0]?.message?.content ?? '[]';
  const jsonText = content.slice(content.indexOf('['), content.lastIndexOf(']') + 1);
  const parsed = JSON.parse(jsonText) as {
    title?: string; description?: string; severity?: string; routeSlug?: string | null;
  }[];
  return parsed.slice(0, 5).filter((item) => item.title).map((item) => ({
    type: 'external-insight',
    title: String(item.title),
    description: String(item.description ?? ''),
    severity: (['info', 'warning', 'critical'].includes(String(item.severity))
      ? item.severity
      : 'info') as SuggestionDoc['severity'],
    routeSlug: item.routeSlug ?? null,
    action: { kind: 'none' as const, value: null },
  }));
}

export interface AnalyzeResult {
  created: SuggestionDoc[];
  externalAi: boolean;
  externalError: string | null;
  analyzedLogs: number;
}

export async function analyze(ctx: AppContext): Promise<AnalyzeResult> {
  const since = Date.now() - 24 * 60 * 60 * 1000;
  const allLogs = await ctx.store.list('requestLogs');
  const logs = allLogs.filter((log) => new Date(log.createdAt).getTime() >= since);
  const routes = await ctx.store.list('routes');
  const enabledSlugs = routes.filter((route) => route.enabled).map((route) => route.slug);

  const drafts: { draft: Draft; source: 'rule' | 'external' }[] =
    ruleBasedDrafts(logs, enabledSlugs).map((draft) => ({ draft, source: 'rule' as const }));

  let externalError: string | null = null;
  const aiEnabled = await ctx.settings.boolean('ai.enabled');
  if (aiEnabled && externalAiConfigured(ctx)) {
    try {
      const external = await externalDrafts(ctx, logs);
      drafts.push(...external.map((draft) => ({ draft, source: 'external' as const })));
    } catch (error) {
      externalError = (error as Error).message;
    }
  }

  const existing = await ctx.store.list('suggestions');
  const pendingKeys = new Set(
    existing.filter((s) => s.status === 'pending').map((s) => `${s.type}:${s.routeSlug ?? ''}`),
  );
  const created: SuggestionDoc[] = [];
  for (const { draft, source } of drafts) {
    const key = `${draft.type}:${draft.routeSlug ?? ''}`;
    if (pendingKeys.has(key)) continue;
    const now = nowIso();
    const doc: SuggestionDoc = {
      id: newId(),
      createdAt: now,
      updatedAt: now,
      source,
      type: draft.type,
      title: draft.title,
      description: draft.description,
      severity: draft.severity,
      routeSlug: draft.routeSlug,
      action: draft.action,
      status: 'pending',
      decidedBy: null,
      decidedAt: null,
    };
    await ctx.store.put('suggestions', doc);
    created.push(doc);
    pendingKeys.add(key);
  }

  return {
    created,
    externalAi: externalAiConfigured(ctx),
    externalError,
    analyzedLogs: logs.length,
  };
}
