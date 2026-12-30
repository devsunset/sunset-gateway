// PostgreSQL 저장소: 일반 문서는 documents(JSONB), 요청 로그는 전용 테이블에 저장합니다.
// Node판과 같은 스키마를 시작 시 자동 생성합니다(멱등).
package main

import (
	"context"
	"encoding/json"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

type PostgresStore struct {
	pool *pgxpool.Pool
}

func NewPostgresStore(databaseURL string) (*PostgresStore, error) {
	config, err := pgxpool.ParseConfig(databaseURL)
	if err != nil {
		return nil, err
	}
	config.MaxConns = 10
	if config.ConnConfig.ConnectTimeout == 0 {
		config.ConnConfig.ConnectTimeout = 5 * time.Second
	}
	pool, err := pgxpool.NewWithConfig(context.Background(), config)
	if err != nil {
		return nil, err
	}
	return &PostgresStore{pool: pool}, nil
}

func (s *PostgresStore) Kind() string { return "postgres" }

func (s *PostgresStore) Init(ctx context.Context) error {
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	_, err := s.pool.Exec(ctx, `
		CREATE TABLE IF NOT EXISTS documents (
			collection TEXT NOT NULL,
			id TEXT NOT NULL,
			doc JSONB NOT NULL,
			updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
			PRIMARY KEY (collection, id)
		);
		CREATE TABLE IF NOT EXISTS request_logs (
			id TEXT PRIMARY KEY,
			created_at TIMESTAMPTZ NOT NULL,
			route_slug TEXT NOT NULL,
			status_code INTEGER NOT NULL,
			doc JSONB NOT NULL
		);
		CREATE INDEX IF NOT EXISTS idx_request_logs_created ON request_logs (created_at DESC);
		CREATE INDEX IF NOT EXISTS idx_request_logs_route ON request_logs (route_slug, created_at DESC);
	`)
	return err
}

func (s *PostgresStore) Close() error {
	s.pool.Close()
	return nil
}

func queryCtx(ctx context.Context) (context.Context, context.CancelFunc) {
	if _, hasDeadline := ctx.Deadline(); hasDeadline {
		return ctx, func() {}
	}
	return context.WithTimeout(ctx, 30*time.Second)
}

func (s *PostgresStore) List(ctx context.Context, collection string) ([]json.RawMessage, error) {
	ctx, cancel := queryCtx(ctx)
	defer cancel()
	var rows interface {
		Next() bool
		Scan(...any) error
		Err() error
		Close()
	}
	var err error
	if collection == "requestLogs" {
		rows, err = s.pool.Query(ctx,
			"SELECT doc FROM request_logs ORDER BY created_at DESC LIMIT 10000")
	} else {
		rows, err = s.pool.Query(ctx,
			"SELECT doc FROM documents WHERE collection = $1", collection)
	}
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []json.RawMessage
	for rows.Next() {
		var doc []byte
		if err := rows.Scan(&doc); err != nil {
			return nil, err
		}
		out = append(out, json.RawMessage(doc))
	}
	return out, rows.Err()
}

func (s *PostgresStore) Get(ctx context.Context, collection, id string) (json.RawMessage, error) {
	ctx, cancel := queryCtx(ctx)
	defer cancel()
	var doc []byte
	var err error
	if collection == "requestLogs" {
		err = s.pool.QueryRow(ctx, "SELECT doc FROM request_logs WHERE id = $1", id).Scan(&doc)
	} else {
		err = s.pool.QueryRow(ctx,
			"SELECT doc FROM documents WHERE collection = $1 AND id = $2", collection, id).Scan(&doc)
	}
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, nil
		}
		return nil, err
	}
	return json.RawMessage(doc), nil
}

func (s *PostgresStore) Put(ctx context.Context, collection, id string, doc json.RawMessage) error {
	ctx, cancel := queryCtx(ctx)
	defer cancel()
	if collection == "requestLogs" {
		var record struct {
			CreatedAt  string `json:"createdAt"`
			RouteSlug  string `json:"routeSlug"`
			StatusCode int    `json:"statusCode"`
		}
		if err := json.Unmarshal(doc, &record); err != nil {
			return err
		}
		_, err := s.pool.Exec(ctx,
			`INSERT INTO request_logs (id, created_at, route_slug, status_code, doc)
			 VALUES ($1, $2, $3, $4, $5)
			 ON CONFLICT (id) DO UPDATE SET doc = EXCLUDED.doc`,
			id, record.CreatedAt, record.RouteSlug, record.StatusCode, string(doc))
		return err
	}
	_, err := s.pool.Exec(ctx,
		`INSERT INTO documents (collection, id, doc, updated_at)
		 VALUES ($1, $2, $3, now())
		 ON CONFLICT (collection, id) DO UPDATE SET doc = EXCLUDED.doc, updated_at = now()`,
		collection, id, string(doc))
	return err
}

func (s *PostgresStore) Remove(ctx context.Context, collection, id string) (bool, error) {
	ctx, cancel := queryCtx(ctx)
	defer cancel()
	var tag interface{ RowsAffected() int64 }
	var err error
	if collection == "requestLogs" {
		tag, err = s.pool.Exec(ctx, "DELETE FROM request_logs WHERE id = $1", id)
	} else {
		tag, err = s.pool.Exec(ctx,
			"DELETE FROM documents WHERE collection = $1 AND id = $2", collection, id)
	}
	if err != nil {
		return false, err
	}
	return tag.RowsAffected() > 0, nil
}

func (s *PostgresStore) PruneRequestLogs(ctx context.Context, beforeIso string) (int64, error) {
	ctx, cancel := queryCtx(ctx)
	defer cancel()
	tag, err := s.pool.Exec(ctx, "DELETE FROM request_logs WHERE created_at < $1", beforeIso)
	if err != nil {
		return 0, err
	}
	return tag.RowsAffected(), nil
}
