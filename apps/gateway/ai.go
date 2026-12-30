package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"math"
	"net/http"
	"net/url"
	"sort"
	"strings"
	"time"
)

func (a *App) externalAIConfigured() bool {
	return a.Config.AIBaseURL != "" && a.Config.AIAPIKey != "" && a.Config.AIModel != ""
}

// validateAIBaseURL은 외부 AI 주소가 https이거나 정확한 루프백 호스트의
// http인지 검사합니다. 접두사 비교는 http://localhost.evil.example 같은
// 호스트를 통과시켜 API 키를 외부로 보낼 수 있어 URL을 파싱해 비교합니다.
// 반환값 allowPrivate는 다이얼 검사에 전달할 사설 허용 여부입니다.
func validateAIBaseURL(raw string) (allowPrivate bool, err error) {
	parsed, parseErr := url.Parse(strings.TrimSuffix(raw, "/"))
	if parseErr != nil || parsed.Host == "" || parsed.User != nil ||
		parsed.RawQuery != "" || parsed.Fragment != "" {
		return false, fmt.Errorf("외부 AI 주소 형식이 올바르지 않습니다")
	}
	host := strings.TrimSuffix(strings.ToLower(parsed.Hostname()), ".")
	switch parsed.Scheme {
	case "https":
		// 메타데이터·사설 주소로의 https 호출도 다이얼 단계에서 막습니다.
		if addr, ok := hostIP(host); ok && ipBlocked(addr, false) {
			return false, fmt.Errorf("외부 AI 주소가 차단된 주소입니다")
		}
		if host == "metadata.google.internal" {
			return false, fmt.Errorf("외부 AI 주소가 차단된 주소입니다")
		}
		return false, nil
	case "http":
		if host == "localhost" || host == "127.0.0.1" || host == "::1" {
			return true, nil
		}
	}
	return false, fmt.Errorf("외부 AI 주소는 https여야 합니다")
}

type suggestionDraft struct {
	Type        string
	Title       string
	Description string
	Severity    string
	RouteSlug   *string
	Action      SuggestionAction
}

// ruleBasedDrafts: 규칙 기반 분석. 외부 AI 키가 없어도 항상 동작합니다.
func ruleBasedDrafts(logs []RequestLogDoc, routeSlugs []string) []suggestionDraft {
	var drafts []suggestionDraft
	byRoute := map[string][]RequestLogDoc{}
	var routeOrder []string
	for _, log := range logs {
		if _, seen := byRoute[log.RouteSlug]; !seen {
			routeOrder = append(routeOrder, log.RouteSlug)
		}
		byRoute[log.RouteSlug] = append(byRoute[log.RouteSlug], log)
	}
	for _, slug := range routeOrder {
		routeLogs := byRoute[slug]
		total := len(routeLogs)
		errorsCount, rateLimited, authFailures := 0, 0, 0
		var durationSum int64
		for _, log := range routeLogs {
			if log.StatusCode >= 500 {
				errorsCount++
			}
			if log.StatusCode == 429 {
				rateLimited++
			}
			if log.StatusCode == 401 || log.StatusCode == 403 {
				authFailures++
			}
			durationSum += log.DurationMs
		}
		avgDuration := float64(0)
		if total > 0 {
			avgDuration = float64(durationSum) / float64(total)
		}
		slugCopy := slug
		if total >= 10 && float64(errorsCount)/float64(total) >= 0.2 {
			severity := "warning"
			if float64(errorsCount)/float64(total) >= 0.5 {
				severity = "critical"
			}
			drafts = append(drafts, suggestionDraft{
				Type:  "error-rate-spike",
				Title: fmt.Sprintf("%s 라우트 오류율 급증", slug),
				Description: fmt.Sprintf(
					"최근 %d건 중 %d건(%d%%)이 5xx 오류입니다. 업스트림 상태를 확인하고, 필요하면 라우트를 비활성화하십시오.",
					total, errorsCount, int(math.Round(float64(errorsCount)/float64(total)*100))),
				Severity: severity, RouteSlug: &slugCopy,
				Action: SuggestionAction{Kind: "none"},
			})
		}
		if total >= 5 && avgDuration >= 2000 {
			timeoutValue := math.Ceil(avgDuration*2/1000) * 1000
			drafts = append(drafts, suggestionDraft{
				Type:  "slow-route",
				Title: fmt.Sprintf("%s 라우트 응답 지연", slug),
				Description: fmt.Sprintf(
					"평균 응답 시간이 %dms입니다. 타임아웃을 %dms로 늘리거나 업스트림 성능을 개선하십시오.",
					int(math.Round(avgDuration)), int(timeoutValue)),
				Severity: "warning", RouteSlug: &slugCopy,
				Action: SuggestionAction{Kind: "route.timeout", Value: &timeoutValue},
			})
		}
		if rateLimited >= 5 {
			drafts = append(drafts, suggestionDraft{
				Type:  "rate-limit-frequent",
				Title: fmt.Sprintf("%s 라우트 속도 제한 빈발", slug),
				Description: fmt.Sprintf(
					"429 응답이 %d건 발생했습니다. 정상 트래픽이면 분당 제한을 상향하십시오.", rateLimited),
				Severity: "warning", RouteSlug: &slugCopy,
				Action: SuggestionAction{Kind: "route.rateLimit"},
			})
		}
		if authFailures >= 10 {
			drafts = append(drafts, suggestionDraft{
				Type:  "auth-failure-frequent",
				Title: fmt.Sprintf("%s 라우트 인증 실패 다발", slug),
				Description: fmt.Sprintf(
					"인증 실패(401/403)가 %d건 발생했습니다. API 키 오용이나 공격 시도인지 확인하십시오.", authFailures),
				Severity: "critical", RouteSlug: &slugCopy,
				Action: SuggestionAction{Kind: "none"},
			})
		}
	}
	for _, slug := range routeSlugs {
		if _, used := byRoute[slug]; !used {
			slugCopy := slug
			drafts = append(drafts, suggestionDraft{
				Type:        "unused-route",
				Title:       fmt.Sprintf("%s 라우트 미사용", slug),
				Description: "분석 기간 동안 호출이 없습니다. 더 이상 쓰지 않는 라우트면 비활성화하십시오.",
				Severity:    "info", RouteSlug: &slugCopy,
				Action: SuggestionAction{Kind: "route.disable"},
			})
		}
	}
	return drafts
}

// externalDrafts: OpenAI 호환 /chat/completions 추가 분석. 실패해도 규칙 기반 결과는 유지됩니다.
func (a *App) externalDrafts(ctx context.Context, logs []RequestLogDoc) ([]suggestionDraft, error) {
	errorsCount, rateLimited := 0, 0
	var durationSum int64
	byRoute := map[string][]RequestLogDoc{}
	for _, log := range logs {
		if log.StatusCode >= 500 {
			errorsCount++
		}
		if log.StatusCode == 429 {
			rateLimited++
		}
		durationSum += log.DurationMs
		byRoute[log.RouteSlug] = append(byRoute[log.RouteSlug], log)
	}
	avgDuration := 0
	if len(logs) > 0 {
		avgDuration = int(math.Round(float64(durationSum) / float64(len(logs))))
	}
	slugs := make([]string, 0, len(byRoute))
	for slug := range byRoute {
		slugs = append(slugs, slug)
	}
	sort.Strings(slugs)
	routeSummary := make([]map[string]any, 0, len(slugs))
	for _, slug := range slugs {
		routeLogs := byRoute[slug]
		routeErrors := 0
		var routeDuration int64
		for _, log := range routeLogs {
			if log.StatusCode >= 500 {
				routeErrors++
			}
			routeDuration += log.DurationMs
		}
		routeSummary = append(routeSummary, map[string]any{
			"slug": slug, "count": len(routeLogs), "errors": routeErrors,
			"avgDurationMs": int(math.Round(float64(routeDuration) / float64(maxInt(1, len(routeLogs))))),
		})
	}
	summary := map[string]any{
		"total": len(logs), "errors": errorsCount, "rateLimited": rateLimited,
		"avgDurationMs": avgDuration, "byRoute": routeSummary,
	}
	summaryJSON, _ := marshalNoEscape(summary)
	payload, _ := marshalNoEscape(map[string]any{
		"model":       a.Config.AIModel,
		"temperature": 0.2,
		"messages": []any{
			map[string]any{
				"role": "system",
				"content": "You are an API gateway operations analyst. Reply ONLY with a JSON array of suggestions: " +
					`[{"title":string,"description":string,"severity":"info"|"warning"|"critical","routeSlug":string|null}]. ` +
					"Write title and description in Korean. Maximum 5 items.",
			},
			map[string]any{"role": "user", "content": string(summaryJSON)},
		},
	})
	base := strings.TrimSuffix(a.Config.AIBaseURL, "/")
	allowPrivate, err := validateAIBaseURL(base)
	if err != nil {
		return nil, err
	}
	reqCtx, cancel := context.WithTimeout(
		withAllowPrivateUpstream(ctx, allowPrivate), 30*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(reqCtx, http.MethodPost, base+"/chat/completions", bytes.NewReader(payload))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+a.Config.AIAPIKey)
	aiClient := &http.Client{
		Timeout: 30 * time.Second,
		Transport: &http.Transport{
			Proxy:               nil,
			DialContext:         a.dialUpstream,
			TLSHandshakeTimeout: 10 * time.Second,
			ForceAttemptHTTP2:   true,
		},
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
	resp, err := aiClient.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(io.LimitReader(resp.Body, 4*1024*1024))
	if err != nil {
		return nil, err
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, fmt.Errorf("외부 AI 응답 오류: %d", resp.StatusCode)
	}
	var parsed struct {
		Choices []struct {
			Message struct {
				Content string `json:"content"`
			} `json:"message"`
		} `json:"choices"`
	}
	if err := json.Unmarshal(body, &parsed); err != nil {
		return nil, err
	}
	content := "[]"
	if len(parsed.Choices) > 0 && parsed.Choices[0].Message.Content != "" {
		content = parsed.Choices[0].Message.Content
	}
	start := strings.Index(content, "[")
	end := strings.LastIndex(content, "]")
	if start < 0 || end < start {
		return nil, fmt.Errorf("외부 AI 응답에서 JSON 배열을 찾을 수 없습니다")
	}
	var items []struct {
		Title       string  `json:"title"`
		Description string  `json:"description"`
		Severity    string  `json:"severity"`
		RouteSlug   *string `json:"routeSlug"`
	}
	if err := json.Unmarshal([]byte(content[start:end+1]), &items); err != nil {
		return nil, err
	}
	var drafts []suggestionDraft
	for _, item := range items {
		if len(drafts) >= 5 {
			break
		}
		if item.Title == "" {
			continue
		}
		severity := item.Severity
		if severity != "info" && severity != "warning" && severity != "critical" {
			severity = "info"
		}
		drafts = append(drafts, suggestionDraft{
			Type: "external-insight", Title: item.Title, Description: item.Description,
			Severity: severity, RouteSlug: item.RouteSlug,
			Action: SuggestionAction{Kind: "none"},
		})
	}
	return drafts, nil
}

type analyzeResult struct {
	Created       []SuggestionDoc
	ExternalAI    bool
	ExternalError *string
	AnalyzedLogs  int
}

func (a *App) analyze(ctx context.Context) (*analyzeResult, error) {
	since := time.Now().Add(-24 * time.Hour)
	allLogs, err := listTyped[RequestLogDoc](ctx, a.Store, "requestLogs")
	if err != nil {
		return nil, err
	}
	var logs []RequestLogDoc
	for _, log := range allLogs {
		if createdAt, err := time.Parse(time.RFC3339Nano, log.CreatedAt); err == nil && !createdAt.Before(since) {
			logs = append(logs, log)
		}
	}
	routes, err := listTyped[RouteDoc](ctx, a.Store, "routes")
	if err != nil {
		return nil, err
	}
	var enabledSlugs []string
	for _, route := range routes {
		if route.Enabled {
			enabledSlugs = append(enabledSlugs, route.Slug)
		}
	}

	type sourcedDraft struct {
		draft  suggestionDraft
		source string
	}
	var drafts []sourcedDraft
	for _, draft := range ruleBasedDrafts(logs, enabledSlugs) {
		drafts = append(drafts, sourcedDraft{draft, "rule"})
	}
	var externalError *string
	if a.Settings.Boolean(ctx, "ai.enabled") && a.externalAIConfigured() {
		external, err := a.externalDrafts(ctx, logs)
		if err != nil {
			// 내부 주소·자격 증명이 담길 수 있는 원본 오류는 노출하지 않습니다.
			message := "외부 AI 분석에 실패했습니다."
			externalError = &message
		} else {
			for _, draft := range external {
				drafts = append(drafts, sourcedDraft{draft, "external"})
			}
		}
	}

	existing, err := listTyped[SuggestionDoc](ctx, a.Store, "suggestions")
	if err != nil {
		return nil, err
	}
	pendingKeys := map[string]bool{}
	for _, suggestion := range existing {
		if suggestion.Status == "pending" {
			pendingKeys[suggestion.Type+":"+deref(suggestion.RouteSlug)] = true
		}
	}
	created := []SuggestionDoc{}
	for _, item := range drafts {
		key := item.draft.Type + ":" + deref(item.draft.RouteSlug)
		if pendingKeys[key] {
			continue
		}
		now := nowIso()
		doc := SuggestionDoc{
			ID: newID(), CreatedAt: now, UpdatedAt: now, Source: item.source,
			Type: item.draft.Type, Title: item.draft.Title, Description: item.draft.Description,
			Severity: item.draft.Severity, RouteSlug: item.draft.RouteSlug,
			Action: item.draft.Action, Status: "pending",
		}
		if err := putTyped(ctx, a.Store, "suggestions", doc.ID, doc); err != nil {
			return nil, err
		}
		created = append(created, doc)
		pendingKeys[key] = true
	}
	return &analyzeResult{
		Created: created, ExternalAI: a.externalAIConfigured(),
		ExternalError: externalError, AnalyzedLogs: len(logs),
	}, nil
}

func maxInt(a, b int) int {
	if a > b {
		return a
	}
	return b
}
