// SUNSET GATEWAY 코어(Go판) 진입점.
// Node판과 같은 환경변수·포트·API 계약으로 동작하는 단일 정적 바이너리입니다.
package main

import (
	"context"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"syscall"
	"time"
)

func parseLogLevel(level string) slog.Level {
	switch strings.ToLower(level) {
	case "trace", "debug":
		return slog.LevelDebug
	case "warn", "warning":
		return slog.LevelWarn
	case "error", "fatal":
		return slog.LevelError
	case "silent":
		return slog.Level(100)
	default:
		return slog.LevelInfo
	}
}

func main() {
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, "게이트웨이 시작 실패:", err.Error())
		os.Exit(1)
	}
}

func run() error {
	cfg := loadConfig()
	if err := validateRuntimeConfig(cfg); err != nil {
		return err
	}
	slog.SetDefault(slog.New(slog.NewJSONHandler(os.Stdout, &slog.HandlerOptions{
		Level: parseLogLevel(cfg.LogLevel),
	})))
	ctx := context.Background()
	app, err := buildApp(ctx, cfg)
	if err != nil {
		return err
	}
	server := &http.Server{
		Addr:              net.JoinHostPort(cfg.Host, strconv.Itoa(cfg.Port)),
		Handler:           app.handler(),
		ReadHeaderTimeout: 10 * time.Second,
		IdleTimeout:       120 * time.Second,
		MaxHeaderBytes:    64 * 1024,
		// 본문·SSE·WebSocket은 장시간 유지될 수 있어 전체 읽기/쓰기 타임아웃은 걸지 않습니다.
	}
	listener, err := net.Listen("tcp", server.Addr)
	if err != nil {
		return err
	}
	slog.Info("SUNSET GATEWAY 코어 시작",
		"port", cfg.Port, "store", app.Status.Store,
		"storeFallback", app.Status.StoreFallback,
		"kv", app.Status.Kv, "kvFallback", app.Status.KvFallback)

	shutdown := make(chan os.Signal, 1)
	signal.Notify(shutdown, syscall.SIGTERM, syscall.SIGINT)
	serverErr := make(chan error, 1)
	go func() {
		serverErr <- server.Serve(listener)
	}()
	select {
	case err := <-serverErr:
		if err == http.ErrServerClosed {
			return nil
		}
		return err
	case signal := <-shutdown:
		slog.Info("종료 신호 수신: 진행 중 요청 완료 대기",
			"signal", signal.String(), "inFlight", app.InFlight.Load())
		// 새 연결을 받지 않고 진행 중 요청이 끝나면 종료합니다.
		// 30초를 넘기면 남은 연결을 강제 종료합니다.
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		if err := server.Shutdown(shutdownCtx); err != nil {
			slog.Warn("종료 대기 시간 초과: 연결 강제 종료", "inFlight", app.InFlight.Load())
			_ = server.Close()
		}
		app.close(context.Background())
		return nil
	}
}
