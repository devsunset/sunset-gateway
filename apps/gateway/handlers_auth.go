package main

import (
	"net/http"
	"strconv"
)

func (a *App) registerAuthRoutes(rt *router) {
	rt.add(http.MethodPost, "/api/auth/login", func(w http.ResponseWriter, r *http.Request, rc *requestContext) error {
		body, err := a.readAdminBody(r)
		if err != nil {
			return err
		}
		var input struct {
			Username string `json:"username"`
			Password string `json:"password"`
		}
		if err := decodeBody(body, &input); err != nil {
			return err
		}
		if err := checkString("username", input.Username, 1, 100); err != nil {
			return err
		}
		if err := checkString("password", input.Password, 1, 200); err != nil {
			return err
		}
		ctx := r.Context()

		// 로그인 실패 잠금(kv 공유): 계정+IP 5회, 계정 전체 20회(분산 IP 공격),
		// IP 전체 50회(크리덴셜 스터핑)를 5분 윈도우로 제한합니다.
		userKey := sha256Hex(input.Username)[:16]
		limitKeys := []struct {
			key       string
			threshold int
		}{
			{"login-fail:" + userKey + ":" + rc.ClientIP, 5},
			{"login-fail-user:" + userKey, 20},
			{"login-fail-ip:" + rc.ClientIP, 50},
		}
		locked := false
		for _, limit := range limitKeys {
			raw, ok, err := a.Kv.Get(ctx, limit.key)
			if err != nil && a.Kv.Kind() == "redis" {
				// 잠금 저장소 장애 시 무제한 시도를 허용하지 않습니다.
				return &ApiError{Status: 503, Code: "LOGIN_UNAVAILABLE",
					Message: "로그인 서비스를 일시적으로 사용할 수 없습니다."}
			}
			failures := 0
			if ok {
				failures, _ = strconv.Atoi(raw)
			}
			if failures >= limit.threshold {
				locked = true
			}
		}
		if locked {
			w.Header().Set("Retry-After", "300")
			writeJSON(w, 429, map[string]any{
				"error": map[string]any{
					"code":    "LOGIN_LOCKED",
					"message": "로그인 실패가 반복되어 계정이 잠겼습니다. 5분 후 다시 시도하십시오.",
				},
			})
			return nil
		}

		users, err := listTyped[UserDoc](ctx, a.Store, "users")
		if err != nil {
			return err
		}
		var user *UserDoc
		for i := range users {
			if users[i].Username == input.Username {
				user = &users[i]
				break
			}
		}
		// bcrypt CPU 고갈 방지: 동시 로그인 검증 수를 제한합니다.
		select {
		case a.loginSem <- struct{}{}:
			defer func() { <-a.loginSem }()
		case <-ctx.Done():
			return ctx.Err()
		}
		// 존재하지 않는 사용자도 bcrypt 비용을 치러 존재 여부가 타이밍으로 새지 않게 합니다.
		hashToVerify := dummyPasswordHash
		if user != nil {
			hashToVerify = user.PasswordHash
		}
		passwordOK := verifyPassword(input.Password, hashToVerify)
		ok := user != nil && user.Enabled && passwordOK
		if !ok {
			for _, limit := range limitKeys {
				_, _ = a.Kv.Increment(ctx, limit.key, 300)
			}
			var userID *string
			if user != nil {
				userID = &user.ID
			}
			a.audit(ctx, rc, "auth.login.failed", "user", userID, "로그인 실패: "+input.Username)
			return errUnauthorized("사용자 이름 또는 비밀번호가 올바르지 않습니다.", "LOGIN_FAILED")
		}

		_ = a.Kv.Delete(ctx, limitKeys[0].key)
		_ = a.Kv.Delete(ctx, limitKeys[1].key)
		now := nowIso()
		user.LastLoginAt = &now
		user.UpdatedAt = now
		if err := putTyped(ctx, a.Store, "users", user.ID, *user); err != nil {
			return err
		}
		roles, err := listTyped[RoleDoc](ctx, a.Store, "roles")
		if err != nil {
			return err
		}
		authUser := resolveAuthUser(roles, user)
		token, err := signToken(a.Config, user)
		if err != nil {
			return err
		}
		http.SetCookie(w, &http.Cookie{
			Name: "sunset_token", Value: token, HttpOnly: true,
			Secure:   rc.Protocol == "https",
			SameSite: http.SameSiteStrictMode, Path: "/", MaxAge: 8 * 60 * 60,
		})
		rc.AuthUser = authUser
		a.audit(ctx, rc, "auth.login", "user", &user.ID, "로그인: "+user.Username)
		writeJSON(w, 200, map[string]any{
			"token": token,
			"user": map[string]any{
				"id": authUser.ID, "username": authUser.Username,
				"displayName": authUser.DisplayName, "roles": authUser.Roles,
			},
			"permissions":        authUser.Permissions,
			"mustChangePassword": authUser.MustChangePassword,
		})
		return nil
	})

	rt.add(http.MethodGet, "/api/auth/me",
		a.requirePermission("", func(w http.ResponseWriter, r *http.Request, rc *requestContext) error {
			user, err := getTyped[UserDoc](r.Context(), a.Store, "users", rc.AuthUser.ID)
			if err != nil {
				return err
			}
			if user == nil {
				return errUnauthorized("", "")
			}
			roles, err := listTyped[RoleDoc](r.Context(), a.Store, "roles")
			if err != nil {
				return err
			}
			writeJSON(w, 200, map[string]any{
				"user":               publicUser(user, roles),
				"permissions":        rc.AuthUser.Permissions,
				"mustChangePassword": user.MustChangePassword,
			})
			return nil
		}))

	rt.add(http.MethodPost, "/api/auth/change-password",
		a.requirePermission("", func(w http.ResponseWriter, r *http.Request, rc *requestContext) error {
			body, err := a.readAdminBody(r)
			if err != nil {
				return err
			}
			var input struct {
				CurrentPassword string `json:"currentPassword"`
				NewPassword     string `json:"newPassword"`
			}
			if err := decodeBody(body, &input); err != nil {
				return err
			}
			if err := checkString("currentPassword", input.CurrentPassword, 1, 200); err != nil {
				return err
			}
			if err := checkString("newPassword", input.NewPassword, 8, 200); err != nil {
				return err
			}
			if err := checkPasswordLength("newPassword", input.NewPassword); err != nil {
				return err
			}
			ctx := r.Context()
			user, err := getTyped[UserDoc](ctx, a.Store, "users", rc.AuthUser.ID)
			if err != nil {
				return err
			}
			if user == nil {
				return errUnauthorized("", "")
			}
			if !verifyPassword(input.CurrentPassword, user.PasswordHash) {
				return badRequestError("현재 비밀번호가 올바르지 않습니다.", "CURRENT_PASSWORD_INVALID")
			}
			if input.CurrentPassword == input.NewPassword {
				return badRequestError("새 비밀번호는 현재 비밀번호와 달라야 합니다.", "")
			}
			hash, err := hashPassword(input.NewPassword)
			if err != nil {
				return err
			}
			user.PasswordHash = hash
			user.MustChangePassword = false
			user.TokenVersion++
			user.UpdatedAt = nowIso()
			if err := putTyped(ctx, a.Store, "users", user.ID, *user); err != nil {
				return err
			}
			a.audit(ctx, rc, "auth.change-password", "user", &user.ID, "비밀번호 변경")
			// 기존 토큰은 폐기되고, 현재 세션용 새 토큰을 발급합니다.
			token, err := signToken(a.Config, user)
			if err != nil {
				return err
			}
			http.SetCookie(w, &http.Cookie{
				Name: "sunset_token", Value: token, HttpOnly: true,
				Secure:   rc.Protocol == "https",
				SameSite: http.SameSiteStrictMode, Path: "/", MaxAge: 8 * 60 * 60,
			})
			writeJSON(w, 200, map[string]any{
				"ok": true, "mustChangePassword": false, "token": token,
			})
			return nil
		}))

	rt.add(http.MethodPost, "/api/auth/logout", func(w http.ResponseWriter, r *http.Request, rc *requestContext) error {
		// 제시된 토큰을 서버에서도 폐기합니다(복사본 재사용 방지, 전체 세션 로그아웃).
		if token := extractToken(r); token != "" {
			if claims, err := verifyToken(a.Config, token); err == nil {
				if user, err := getTyped[UserDoc](r.Context(), a.Store, "users", claims.Subject); err == nil && user != nil &&
					claims.TokenVersion == user.TokenVersion {
					user.TokenVersion++
					user.UpdatedAt = nowIso()
					_ = putTyped(r.Context(), a.Store, "users", user.ID, *user)
				}
			}
		}
		http.SetCookie(w, &http.Cookie{
			Name: "sunset_token", Value: "", Path: "/", MaxAge: -1,
			HttpOnly: true, Secure: rc.Protocol == "https", SameSite: http.SameSiteStrictMode,
		})
		writeJSON(w, 200, map[string]any{"ok": true})
		return nil
	})
}
