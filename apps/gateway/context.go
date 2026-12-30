// 앱 컨텍스트: 저장소·kv·설정·메트릭·캐시·동기화를 한곳에서 공유합니다.
package main

import (
	"context"
	"net/http"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

type App struct {
	Config        Config
	Store         Store
	Kv            KvStore
	Settings      *SettingsService
	Status        DependencyStatus
	Metrics       *Metrics
	Circuits      *circuitStore
	Snapshot      *SnapshotCache
	KeyCache      *KeyCache
	ResponseCache *ResponseCache
	LogQueue      *LogQueue
	Sync          *SharedStateSync
	Tracer        *Tracer
	HTTPClient    *http.Client
	InFlight      atomic.Int64

	auditMu       sync.Mutex
	auditLastHash string
	auditLoaded   bool

	loginSem chan struct{}

	lastUsedMu sync.Mutex
	lastUsedAt map[string]time.Time

	wsMu      sync.Mutex
	wsTunnels map[netConn]bool
}

// netConn은 WebSocket 터널 소켓 추적용 인터페이스입니다.
type netConn interface {
	Close() error
}

func newApp(cfg Config, store Store, kv KvStore, status DependencyStatus) *App {
	settings := NewSettingsService(store)
	snapshot := NewSnapshotCache(store, settings)
	settings.OnInvalidate = snapshot.Invalidate
	metrics := NewMetrics()
	circuits := newCircuitStore()
	app := &App{
		Config: cfg, Store: store, Kv: kv, Settings: settings, Status: status,
		Metrics: metrics, Circuits: circuits, Snapshot: snapshot,
		KeyCache: NewKeyCache(), ResponseCache: NewResponseCache(),
		LogQueue:   NewLogQueue(store, metrics),
		Sync:       NewSharedStateSync(kv, metrics, circuits, false),
		Tracer:     NewTracer(cfg.OTLPEndpoint, metrics),
		loginSem:   make(chan struct{}, 8),
		lastUsedAt: map[string]time.Time{},
		wsTunnels:  map[netConn]bool{},
	}
	app.HTTPClient = &http.Client{
		Transport: &http.Transport{
			// 환경 변수 프록시를 거치면 SSRF 다이얼 검사를 우회하므로 쓰지 않습니다.
			Proxy:                 nil,
			DialContext:           app.dialUpstream,
			MaxIdleConns:          200,
			MaxIdleConnsPerHost:   64,
			IdleConnTimeout:       90 * time.Second,
			TLSHandshakeTimeout:   10 * time.Second,
			ExpectContinueTimeout: 1 * time.Second,
			// 업스트림 gzip은 게이트웨이가 직접 해제·재압축하므로 자동 압축을 끕니다.
			DisableCompression: true,
			ForceAttemptHTTP2:  true,
		},
		// 리다이렉트는 따라가지 않고 그대로 중계합니다(Node판 redirect: manual).
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
	return app
}

// invalidateSnapshot: 관리자 쓰기 후 스냅샷 즉시 무효화(라우트 변경 시 응답 캐시도 함께).
func (a *App) invalidateSnapshot(routeSlug string) {
	a.Snapshot.Invalidate()
	if routeSlug != "" {
		a.ResponseCache.InvalidateRoute(routeSlug)
	}
}

func (a *App) enqueueRequestLog(log RequestLogDoc) {
	a.LogQueue.Enqueue(log)
}

func (a *App) flushRequestLogs(ctx context.Context) {
	_ = a.LogQueue.Flush(ctx)
}

const auditGenesis = "GENESIS"

func auditHash(prevHash string, doc *AuditLogDoc) string {
	parts := []string{
		prevHash, doc.ID, doc.CreatedAt, doc.Actor, doc.Action, doc.Resource,
		deref(doc.ResourceID), doc.Detail, deref(doc.IP), deref(doc.RequestID),
	}
	return sha256Hex(strings.Join(parts, "|"))
}

func deref(s *string) string {
	if s == nil {
		return ""
	}
	return *s
}

// writeAudit: 감사 로그 기록(해시 체인). 체인 순서를 지키기 위해 직렬화합니다.
// 주의: 다중 인스턴스에서는 인스턴스별 체인이 갈라질 수 있습니다(Node판과 동일).
func (a *App) writeAudit(ctx context.Context, entry AuditLogDoc) {
	a.auditMu.Lock()
	defer a.auditMu.Unlock()
	if !a.auditLoaded {
		existing, err := listTyped[AuditLogDoc](ctx, a.Store, "auditLogs")
		if err != nil {
			existing = nil
		}
		var withHash []AuditLogDoc
		for _, doc := range existing {
			if doc.Hash != "" {
				withHash = append(withHash, doc)
			}
		}
		sort.Slice(withHash, func(i, j int) bool {
			return withHash[i].CreatedAt < withHash[j].CreatedAt
		})
		if len(withHash) > 0 {
			a.auditLastHash = withHash[len(withHash)-1].Hash
		} else {
			a.auditLastHash = auditGenesis
		}
		a.auditLoaded = true
	}
	entry.ID = newID()
	entry.CreatedAt = nowIso()
	entry.PrevHash = a.auditLastHash
	entry.Hash = auditHash(entry.PrevHash, &entry)
	if err := putTyped(ctx, a.Store, "auditLogs", entry.ID, entry); err != nil {
		// 감사 로그 저장 실패가 본 작업을 막지 않습니다.
		return
	}
	a.auditLastHash = entry.Hash
}

func (a *App) audit(ctx context.Context, rc *requestContext, action, resource string, resourceID *string, detail string) {
	actor := "system"
	if rc != nil && rc.AuthUser != nil {
		actor = rc.AuthUser.Username
	}
	var ip, requestID *string
	if rc != nil {
		ip = &rc.ClientIP
		requestID = &rc.RequestID
	}
	a.writeAudit(ctx, AuditLogDoc{
		Actor: sanitizeLogValue(actor, 128), Action: action, Resource: resource,
		ResourceID: resourceID, Detail: sanitizeLogValue(detail, 1024),
		IP: ip, RequestID: requestID,
	})
}
